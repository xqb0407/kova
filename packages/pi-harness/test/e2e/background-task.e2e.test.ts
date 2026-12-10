/**
 * 后台任务（Task runInBackground）协议级 e2e：真 sidecar 进程 + 本地脚本化
 * OpenAI 兼容端点（mock 模型真实调用工具，无模型额度）。
 *
 * 覆盖五条主链路：
 * 1. 后台化主链路：父轮立即结束（不等子代理）、报告经 [[task-report]] 内部
 *    消息自动续一轮、Inbox 有终态条目、哨兵不渲染成用户气泡；
 * 2. 忙时不插队：owner 会话在跑时报告入队，父轮结束后才派发（FIFO）；
 * 3. stop_subagent 急停：面板停止入口停 detached 任务，且不产生报告轮；
 * 4. 超时：timeoutMs 到点结算 failed/TASK_TIMEOUT 并回投说明；
 * 5. 崩溃恢复：SIGKILL 后重启显示 interrupted，不重放投递，会话可继续。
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
  /** 一条 assistant 消息里多个 tool call：验证同轮 fan-out / 合批的基础设施 */
  | {
      kind: "tools";
      calls: Array<{ name: string; args: Record<string, unknown> }>;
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

/** 所有 tool 结果拼起来：Task/TaskWait/TaskStop/TaskList 的结果都在这里 */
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
    const model = typeof body.model === "string" ? body.model : "mock-model";
    requestSeq += 1;
    const id = `chatcmpl-${requestSeq}`;
    const created = Math.floor(Date.now() / 1000);
    const chunk = (
      delta: Record<string, unknown>,
      finish: string | null,
    ) => ({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    if (reply.kind === "tool" || reply.kind === "tools") {
      const calls =
        reply.kind === "tool"
          ? [{ name: reply.name, args: reply.args }]
          : reply.calls;
      res.write(
        `data: ${JSON.stringify(
          chunk(
            {
              role: "assistant",
              tool_calls: calls.map((call, index) => ({
                index,
                id: `call_${requestSeq}_${index}`,
                type: "function",
                function: {
                  name: call.name,
                  arguments: JSON.stringify(call.args),
                },
              })),
            },
            null,
          ),
        )}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify(chunk({}, "tool_calls"))}\n\n`,
      );
    } else {
      res.write(
        `data: ${JSON.stringify(chunk({ role: "assistant", content: reply.text }, null))}\n\n`,
      );
      res.write(`data: ${JSON.stringify(chunk({}, "stop"))}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
  };

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunkB) => {
      raw += chunkB.toString();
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
                      tools: toolTextOf(entry).slice(0, 300),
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
    const entry = join(import.meta.dir, "..", "..", "src", "main.ts");
    this.child = spawn(process.execPath, [entry], {
      cwd,
      env: {
        ...process.env,
        PI_DB_PATH: join(cwd, "state.db"),
        PI_TASK_CWD: join(cwd, "task-workspace"),
        PI_LIBRARY_ROOT: join(cwd, "library"),
        PI_LOG_LEVEL: "error",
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

  stop(): void {
    try {
      this.child.kill("SIGKILL");
    } catch {
      /* 已退出 */
    }
  }

  /** 已收到的全部帧快照（负向断言/诊断用） */
  framesSnapshot(): readonly Frame[] {
    return this.frames;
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
  root?: string;
  /** 不显式写总开关：验证新的默认开行为（schema/运行时都不再依赖显式开启） */
  useDefaultBackgroundSetting?: boolean;
}): Promise<{
  root: string;
  workspace: string;
  mock: MockProvider;
  harness: SidecarHarness;
  sessionId: string;
}> {
  const root =
    options.root ?? realpathSync(mkdtempSync(join(tmpdir(), "kova-bg-task-e2e-")));
  if (!options.root) CLEANUPS.push(root);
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

  // 显式确认后台任务总开关（现默认开；关 = Task 工具不下发 runInBackground 参数）。
  // useDefaultBackgroundSetting=true 时跳过写入，验证默认值本身。
  if (!options.useDefaultBackgroundSetting) {
    await harness.command({
      type: "set_subagent_settings",
      settings: { backgroundTasksEnabled: true },
    });
  }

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

/** Task 工具结果文本里的 8 位委派短 id（与 stall e2e 同款提取） */
const shortDelegationId = (body: Body): string | undefined =>
  /Delegation ([0-9a-f]{8})/u.exec(toolTextOf(body))?.[1];

/**
 * 轮询 get_history 直到谓词命中。超时返回最后一次快照（不抛），让调用方的断言
 * 报出真实内容。
 */
async function waitForHistory(
  harness: SidecarHarness,
  sessionId: string,
  predicate: (messages: Frame[]) => boolean,
  timeoutMs = 15_000,
): Promise<Frame[]> {
  const deadline = Date.now() + timeoutMs;
  let messages: Frame[] = [];
  while (Date.now() < deadline) {
    const history = await harness.command({ type: "get_history", sessionId });
    messages = Array.isArray(history.messages) ? (history.messages as Frame[]) : [];
    if (predicate(messages)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return messages;
}

/* --------------------------------- tests --------------------------------- */

describe("后台任务（Task runInBackground）e2e（mock provider，无模型额度）", () => {
  test("主链路：父轮立即结束，报告经 [[task-report]] 自动续一轮", async () => {
    const threadId = "e2e-bg-main";
    const { harness, workspace, mock, sessionId } = await boot({
      threadId,
      router: (body) => {
        if (isTitleRequest(body)) return { kind: "text", text: "Mock Title" };
        if (isSubagentRequest(body)) {
          return {
            kind: "text",
            text: "bg-report-A: finished the survey",
            delayMs: 3_000,
          };
        }
        if (lastUserTextOf(body).startsWith("[[task-report]]")) {
          return { kind: "text", text: "ack: report consumed" };
        }
        if (!toolTextOf(body).includes("Delegation ")) {
          return {
            kind: "tool",
            name: "Task",
            args: {
              agent: "explorer",
              task: "Survey the workspace and report.",
              runInBackground: true,
            },
          };
        }
        return { kind: "text", text: "launched in background" };
      },
    });

    const promptDone = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "start a background explorer task",
    });

    const taskRequest = await mock.waitForRequest(
      (body) => toolTextOf(body).includes("Delegation "),
      15_000,
    );
    const shortId = shortDelegationId(taskRequest);
    expect(shortId).toBeTruthy();

    // 父轮先结束（不等后台任务）
    await promptDone;

    // 父轮结束时任务仍在跑：detached 真的脱离了父轮生命周期
    const snapshot = await harness.command({
      type: "get_subagent_activity",
      delegationId: shortId!,
    });
    expect((snapshot.record as { status?: string }).status).toBe("running");
    expect((snapshot.record as { mode?: string }).mode).toBe("detached");

    // 子代理完成后：报告以内部消息开一轮（含报告原文），父模型回执
    const reportRequest = await mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith("[[task-report]]"),
      30_000,
    );
    const reportText = lastUserTextOf(reportRequest);
    expect(reportText).toContain("bg-report-A");
    expect(reportText).toContain("completed");

    // 哨兵行不渲染成用户气泡（刷新投影同口径）；回执消息在历史里
    //
    // 必须轮询：mock「收到请求」不等于 sidecar「处理完回执并写入历史」——
    // waitForRequest 在 mock 写回响应之前就被唤醒，紧接着查历史是一个真实
    // 竞态，机器有负载时稳定必现（基线代码加压下同样 10 次里失败 6 次）。
    const textOfMessage = (message: Frame): string => {
      if (message.role !== "assistant" && message.role !== "user") return "";
      const parts = Array.isArray(message.parts) ? (message.parts as Frame[]) : [];
      return parts
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => String(part.text))
        .join("");
    };
    const hasAck = (messages: Frame[]) =>
      messages.some(
        (message) => message.role === "assistant" && textOfMessage(message).includes("ack: report consumed"),
      );
    const historyMessages = await waitForHistory(harness, sessionId, hasAck);
    const sentinelBubbles = historyMessages.filter(
      (message) => message.role === "user" && textOfMessage(message).startsWith("[[task-report]]"),
    );
    expect(sentinelBubbles).toHaveLength(0);
    expect(hasAck(historyMessages)).toBe(true);

    // Inbox 收到了子代理终态（子代理条目是 done 态通知，默认列表只回 open，
    // 这里以计数与来源为准）
    const inbox = await harness.command({ type: "list_inbox" });
    const inboxJson = JSON.stringify(inbox);
    expect(inboxJson).toContain('"subagent"');
    expect((inbox.counts as { done?: number } | undefined)?.done ?? 0).toBeGreaterThan(0);
  }, 120_000);

  test("默认后台开启：同轮两个 Task 合批为一次 [[task-report]] 唤醒", async () => {
    const threadId = "e2e-bg-batch";
    // 300ms 默认窗口在 CI 慢机/子代理调度抖动下可能把两份报告拆成两轮；
    // sidecar 在 spawn 时复制 env，boot 返回后即可恢复进程环境。
    const prevBatchMs = process.env.PI_TASK_REPORT_BATCH_MS;
    process.env.PI_TASK_REPORT_BATCH_MS = "2000";
    let booted: Awaited<ReturnType<typeof boot>>;
    try {
      booted = await boot({
      threadId,
      // 不写总开关：验证默认 true（schema/运行时都不再依赖显式开启）
      useDefaultBackgroundSetting: true,
      router: (body) => {
        if (isTitleRequest(body)) return { kind: "text", text: "Mock Title" };
        if (isSubagentRequest(body)) {
          const task = lastUserTextOf(body);
          return {
            kind: "text",
            text: task.includes("first") ? "bg-report-M1" : "bg-report-M2",
            delayMs: 100,
          };
        }
        if (lastUserTextOf(body).startsWith("[[task-report]]")) {
          return { kind: "text", text: "batch ack" };
        }
        if (!toolTextOf(body).includes("Delegation ")) {
          return {
            kind: "tools",
            calls: [
              {
                name: "Task",
                args: {
                  agent: "explorer",
                  task: "first survey",
                  runInBackground: true,
                },
              },
              {
                name: "Task",
                args: {
                  agent: "explorer",
                  task: "second survey",
                  runInBackground: true,
                },
              },
            ],
          };
        }
        return { kind: "text", text: "both launched" };
      },
      });
    } finally {
      if (prevBatchMs === undefined) delete process.env.PI_TASK_REPORT_BATCH_MS;
      else process.env.PI_TASK_REPORT_BATCH_MS = prevBatchMs;
    }
    const { harness, workspace, mock, sessionId } = booted;

    const promptDone = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "start two background tasks",
    });
    await mock.waitForRequest(
      (body) => toolTextOf(body).includes("Delegation "),
      15_000,
    );
    // 默认开不仅要运行时接受参数，模型可见的 Task schema 也必须真的下发参数；
    // 否则模型根本看不到 runInBackground，默认值等于没生效。
    const parentRequest = mock.requests.find(
      (body) =>
        !isSubagentRequest(body) &&
        !isTitleRequest(body) &&
        JSON.stringify(body.tools ?? []).includes('"Task"'),
    );
    expect(parentRequest).toBeTruthy();
    expect(JSON.stringify(parentRequest?.tools)).toContain("runInBackground");
    // 默认后台开启：父轮不等待两个子代理，先结束
    await promptDone;

    const reportRequest = await mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith("[[task-report]]"),
      30_000,
    );
    const reportText = lastUserTextOf(reportRequest);
    expect(reportText).toContain("bg-report-M1");
    expect(reportText).toContain("bg-report-M2");

    // 合批：整轮只出现一条 [[task-report]]，而不是两份报告各开一轮
    const reportTurns = mock.requests.filter((body) =>
      lastUserTextOf(body).startsWith("[[task-report]]"),
    );
    expect(reportTurns).toHaveLength(1);
  }, 120_000);

  test("忙时不插队：报告排在父轮结束后派发（FIFO）", async () => {
    const threadId = "e2e-bg-busy";
    const { harness, workspace, mock, sessionId } = await boot({
      threadId,
      router: (body) => {
        if (isTitleRequest(body)) return { kind: "text", text: "Mock Title" };
        if (isSubagentRequest(body)) {
          return { kind: "text", text: "bg-report-B: done", delayMs: 1_000 };
        }
        if (lastUserTextOf(body).startsWith("[[task-report]]")) {
          return { kind: "text", text: "ack2" };
        }
        if (!toolTextOf(body).includes("Delegation ")) {
          return {
            kind: "tool",
            name: "Task",
            args: {
              agent: "explorer",
              task: "Survey.",
              runInBackground: true,
            },
          };
        }
        if (toolTextOf(body).includes("[background]")) {
          // TaskList 结果已回：父轮收尾
          return { kind: "text", text: "busy-done" };
        }
        // 父代理做一次耗时 6s 的 TaskList：期间子代理完成并投递，必须排队
        return { kind: "tool", name: "TaskList", args: {}, delayMs: 6_000 };
      },
    });

    const promptDone = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "start a background task and stay busy",
    });
    await mock.waitForRequest(
      (body) => toolTextOf(body).includes("Delegation "),
      15_000,
    );
    await promptDone;

    // 报告轮在父轮（busy-done）之后才发起：FIFO 不插队。
    // 派发在父轮 finish 后异步发生，必须等它而不是立即查快照
    const reportRequest = await mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith("[[task-report]]"),
      30_000,
    );
    const busyIndex = mock.requests.findIndex((body) =>
      toolTextOf(body).includes("[background]"),
    );
    const reportIndex = mock.requests.indexOf(reportRequest);
    expect(busyIndex).toBeGreaterThan(-1);
    expect(reportIndex).toBeGreaterThan(busyIndex);
  }, 120_000);

  test("stop_subagent：面板急停 detached 任务，且不产生报告轮", async () => {
    const threadId = "e2e-bg-stop";
    const { harness, workspace, mock, sessionId } = await boot({
      threadId,
      router: (body) => {
        if (isTitleRequest(body)) return { kind: "text", text: "Mock Title" };
        if (isSubagentRequest(body)) {
          return { kind: "text", text: "never finishes", delayMs: 30_000 };
        }
        if (!toolTextOf(body).includes("Delegation ")) {
          return {
            kind: "tool",
            name: "Task",
            args: { agent: "explorer", task: "Slow task.", runInBackground: true },
          };
        }
        return { kind: "text", text: "launched" };
      },
    });

    const promptDone = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "start a slow background task",
    });
    const taskRequest = await mock.waitForRequest(
      (body) => toolTextOf(body).includes("Delegation "),
      15_000,
    );
    const shortId = shortDelegationId(taskRequest)!;
    await promptDone;

    // 面板停止入口（stop_subagent 协议命令，急停区路由）
    const stopped = await harness.command({
      type: "stop_subagent",
      delegationId: shortId!,
    });
    expect(stopped.type).toBe("subagent_stop_result");
    expect(stopped.ok).toBe(true);

    await harness.waitForActivity(
      (item) => item.kind === "status" && item.status === "stopped",
      20_000,
      "subagent stopped",
    );

    // 用户自己停的任务不再唤醒会话：窗口内没有报告轮
    await new Promise((r) => setTimeout(r, 2_500));
    expect(
      mock.requests.some((body) => lastUserTextOf(body).startsWith("[[task-report]]")),
    ).toBe(false);
  }, 90_000);

  test("超时：timeoutMs 到点结算 failed/TASK_TIMEOUT 并回投说明", async () => {
    const threadId = "e2e-bg-timeout";
    const { harness, workspace, mock, sessionId } = await boot({
      threadId,
      router: (body) => {
        if (isTitleRequest(body)) return { kind: "text", text: "Mock Title" };
        if (isSubagentRequest(body)) {
          return { kind: "text", text: "never finishes", delayMs: 30_000 };
        }
        if (lastUserTextOf(body).startsWith("[[task-report]]")) {
          return { kind: "text", text: "ack timeout" };
        }
        if (!toolTextOf(body).includes("Delegation ")) {
          return {
            kind: "tool",
            name: "Task",
            args: {
              agent: "explorer",
              task: "Slow task.",
              runInBackground: true,
              timeoutMs: 3_000,
            },
          };
        }
        return { kind: "text", text: "launched" };
      },
    });

    const promptDone = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "start a background task with a short timeout",
    });
    await mock.waitForRequest(
      (body) => toolTextOf(body).includes("Delegation "),
      15_000,
    );
    await promptDone;

    await harness.waitForActivity(
      (item) => item.kind === "status" && item.status === "failed",
      20_000,
      "subagent failed by timeout",
    );

    // 报告轮说明超时边界（父模型可读）
    const reportRequest = await mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith("[[task-report]]"),
      30_000,
    );
    expect(lastUserTextOf(reportRequest)).toContain("timeout");
  }, 90_000);

  test("排队中的报告跨重启保留 source（队列恢复链）", async () => {
    const threadId = "e2e-bg-queue-restore";
    const { root, workspace, mock, harness, sessionId } = await boot({
      threadId,
      router: (body) => {
        if (isTitleRequest(body)) return { kind: "text", text: "Mock Title" };
        if (isSubagentRequest(body)) {
          return { kind: "text", text: "bg-report-C: queued report", delayMs: 500 };
        }
        if (lastUserTextOf(body).startsWith("[[task-report]]")) {
          return { kind: "text", text: "should not run before restart" };
        }
        if (!toolTextOf(body).includes("Delegation ")) {
          return {
            kind: "tool",
            name: "Task",
            args: { agent: "explorer", task: "Survey.", runInBackground: true },
          };
        }
        // 父轮保持忙碌 10s：报告在轮内入队（不派发）
        return { kind: "tool", name: "TaskList", args: {}, delayMs: 10_000 };
      },
    });

    const promptDone = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "start a background task while staying busy",
    });
    void promptDone.catch(() => {}); // 父轮随后会被 SIGKILL 掐断
    await mock.waitForRequest(
      (body) => toolTextOf(body).includes("Delegation "),
      15_000,
    );
    // 子代理完成 → 报告入队（父轮忙）：等到 queue_update 里出现 source=task
    await harness.waitFor(
      (frame) => {
        if (frame.type !== "thread_event") return false;
        const event = frame.event as
          | { type?: string; followUp?: Array<Record<string, unknown>> }
          | undefined;
        return (
          event?.type === "queue_update" &&
          (event.followUp ?? []).some((item) => item.source === "task")
        );
      },
      20_000,
      "queued task-report item",
    );

    // SIGKILL：报告还排在队列里，没派发
    harness.stop();
    await new Promise((r) => setTimeout(r, 500));

    // 同数据目录重启：队列快照从 JSONL 回放，source 不能丢
    const harness2 = new SidecarHarness();
    await harness2.start(root);
    const queueState = await harness2.command({
      type: "get_queue_state",
      threadId: sessionId,
      sessionId,
    });
    const snapshot = queueState.snapshot as
      | { items?: Array<Record<string, unknown>> }
      | undefined
      | null;
    const restored = (snapshot?.items ?? []).find(
      (item) => item.source === "task",
    );
    expect(restored).toBeDefined();
    expect(String(restored!.text)).toContain("[[task-report]]");

    // 出队载荷同样带 source：前端接力泵重发时据此恢复 internal
    const popped = await harness2.command({
      type: "queue_pop",
      threadId: sessionId,
      sessionId,
    });
    const poppedItem = popped.popped as
      | { source?: string; text?: string }
      | null
      | undefined;
    expect(poppedItem?.source).toBe("task");
    expect(String(poppedItem?.text)).toContain("[[task-report]]");
  }, 120_000);

  test("崩溃恢复：SIGKILL 重启后 interrupted，不重放投递，会话可继续", async () => {
    const threadId = "e2e-bg-crash";
    let reportSeen = false;
    const { root, workspace, mock, harness, sessionId } = await boot({
      threadId,
      router: (body) => {
        if (isTitleRequest(body)) return { kind: "text", text: "Mock Title" };
        if (isSubagentRequest(body)) {
          return { kind: "text", text: "never finishes", delayMs: 30_000 };
        }
        if (lastUserTextOf(body).startsWith("[[task-report]]")) {
          reportSeen = true;
          return { kind: "text", text: "should not happen" };
        }
        if (lastUserTextOf(body) === "ping after restart") {
          return { kind: "text", text: "alive" };
        }
        if (!toolTextOf(body).includes("Delegation ")) {
          return {
            kind: "tool",
            name: "Task",
            args: { agent: "explorer", task: "Slow task.", runInBackground: true },
          };
        }
        return { kind: "text", text: "launched" };
      },
    });

    const promptDone = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "start a task that will be interrupted",
    });
    const taskRequest = await mock.waitForRequest(
      (body) => toolTextOf(body).includes("Delegation "),
      15_000,
    );
    const shortId = shortDelegationId(taskRequest)!;
    await promptDone;

    // SIGKILL：任务跑一半进程没了
    harness.stop();
    await new Promise((r) => setTimeout(r, 500));

    // 同数据目录重启：活动文件回读判 interrupted，无投递重放
    const harness2 = new SidecarHarness();
    await harness2.start(root);
    const snapshot = await harness2.command({
      type: "get_subagent_activity",
      delegationId: shortId!,
    });
    expect((snapshot.record as { status?: string }).status).toBe("interrupted");
    expect(reportSeen).toBe(false);

    // 会话照常可用
    await harness2.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "ping after restart",
    });
    expect(reportSeen).toBe(false);
  }, 120_000);
});

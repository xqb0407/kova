/**
 * Goal 模式协议级 e2e：真 sidecar 进程 + 本地脚本化 OpenAI 兼容端点。
 *
 * 不消耗任何模型额度：mock 端点按请求内容回放 tool call / 文本，驱动真实
 * agent 循环、真实 goal 状态机、真实 Inbox 投影。覆盖：
 * 1. 手动验收标准：提案 → Inbox 列表/详情出现「待确认验收标准」→ 确认命令
 *    （与 Inbox 详情「确认并开始」同一条 goal_confirm_criteria）→ 条目收口；
 * 2. skip 目标：goal_complete 完成 → 再说一句话自动创建新目标；
 * 3. 运行中插话：排队消息让 goal 在轮边界让位（pauseReason=user sent a message）；
 * 4. steer：并入当前轮同样暂停目标。
 *
 * 为什么必须 e2e：goal 的创建、提案、Inbox 投影、确认 kick、队列让位跨
 * protocol → goal 状态机 → inbox store → agent 循环四层，单测只能覆盖其中
 * 一层；这里用真进程把「命令回包 + goal_state + Inbox 条目」串起来断言。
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
  | { kind: "tool"; name: string; args: Record<string, unknown>; delayMs?: number };

type MockProvider = {
  baseUrl: string;
  requests: Body[];
  waitForRequest: (predicate: (body: Body) => boolean, timeoutMs: number) => Promise<Body>;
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

const toolNamesOf = (body: Body): string[] =>
  Array.isArray(body.tools)
    ? (body.tools as Array<{ function?: { name?: unknown } }>)
        .map((tool) => tool?.function?.name)
        .filter((name): name is string => typeof name === "string")
    : [];

const goalIdOf = (body: Body): string | undefined =>
  /Goal id: ([0-9a-fA-F-]{8,})/u.exec(systemTextOf(body))?.[1];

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
        `data: ${JSON.stringify(
          chunk({ role: "assistant", content: reply.text }, null),
        )}\n\n`,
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
      if ("delayMs" in reply && reply.delayMs) {
        setTimeout(() => {
          try {
            writeReply(res, body, reply);
          } catch {
            /* 客户端可能已被 abort */
          }
        }, reply.delayMs);
      } else {
        writeReply(res, body, reply);
      }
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
                    requests.slice(-3).map((entry) => ({
                      tools: toolNamesOf(entry),
                      lastUser: lastUserTextOf(entry).slice(0, 120),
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
    await this.waitFor(
      (frame) => frame.type === "pi_restarted",
      20_000,
      "pi_restarted",
    );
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
    goalAcceptanceMode?: "auto" | "manual" | "skip";
    goalMaxAutoTurns?: number;
    goalMaxDurationMinutes?: number;
    steer?: boolean;
  }): Promise<void> {
    const id = this.send({ type: "prompt", ...input });
    const frame = await this.waitFor(
      (f) =>
        f.id === id &&
        (f.chunk as { type?: string } | undefined)?.type === "finish",
      60_000,
      `prompt finish (${input.text})`,
    );
    if (frame.type === "error") {
      throw new Error(`prompt failed: ${String(frame.errorText)}`);
    }
  }

  async goalState(threadId: string, sessionId: string): Promise<{
    goal: {
      id: string;
      objective: string;
      status: string;
      pauseReason?: string;
      acceptance?: { status: string; items?: Array<{ id: string; text: string }> };
    } | null;
  }> {
    const frame = await this.command({ type: "get_goal_state", threadId, sessionId });
    return frame as {
      goal: {
        id: string;
        objective: string;
        status: string;
        pauseReason?: string;
        acceptance?: { status: string; items?: Array<{ id: string; text: string }> };
      } | null;
    };
  }

  /** 等 kickGoalLoop 发的内部 goal 轮收尾（合成 reqId 以 goal- 开头） */
  waitForGoalTurnFinish(timeoutMs = 30_000): Promise<Frame> {
    return this.waitFor(
      (frame) =>
        typeof frame.id === "string" &&
        frame.id.startsWith("goal-") &&
        (frame.chunk as { type?: string } | undefined)?.type === "finish",
      timeoutMs,
      "goal turn finish",
    );
  }
}

/**
 * 每个 test 自己起 sidecar + mock。模型注册/会话创建重复三行，抽个 helper。
 */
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kova-goal-e2e-")));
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
  await harness.command({
    type: "set_model",
    provider,
    modelId: "mock-model",
  });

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
    mode: "goal",
    approvalLevel: "auto",
  });
  return { root, workspace, mock, harness, sessionId };
}

/* --------------------------------- tests --------------------------------- */

describe("goal 模式 e2e（mock provider，无模型额度）", () => {
  test("手动提案 → Inbox 待确认条目 → 确认命令 → 条目收口", async () => {
    const { harness, workspace, sessionId } = await boot({
      threadId: "e2e-goal-inbox",
      router: (body) => {
        const lastUser = lastUserTextOf(body);
        if (
          toolNamesOf(body).includes("goal_propose_criteria") &&
          !lastUser.startsWith("[[goal-continue]]")
        ) {
          return {
            kind: "tool",
            name: "goal_propose_criteria",
            args: { criteria: ["README 有 API 章节", "pnpm test 全绿"] },
          };
        }
        return { kind: "text", text: "ok" };
      },
    });

    await harness.prompt({
      threadId: "e2e-goal-inbox",
      sessionId,
      cwd: workspace,
      text: "把 README 补全",
      goalAcceptanceMode: "manual",
      // 提案轮算 1 轮；确认后的 kick 轮结束时正好触发上限，避免测试里无限续跑
      goalMaxAutoTurns: 1,
    });

    const inbox = await harness.command({ type: "list_inbox" });
    const items = Array.isArray(inbox.items) ? (inbox.items as Frame[]) : [];
    const item = items.find((entry) => entry.kind === "goal");
    expect(item).toBeTruthy();
    expect(String(item?.title ?? "")).toContain("待确认");
    const detail = await harness.command({
      type: "inbox_item",
      itemId: String(item?.id ?? ""),
    });
    const goalDetail = (detail.detail as { kind?: string; goal?: { goal?: Frame } } | undefined);
    expect(goalDetail?.kind).toBe("goal");
    const goal = goalDetail?.goal?.goal as
      | { acceptance?: { status?: string; items?: unknown[] } }
      | undefined;
    expect(goal?.acceptance?.status).toBe("proposed");
    expect(goal?.acceptance?.items?.length).toBe(2);

    // 与 Inbox 详情「确认并开始」同一条命令（不带 approvalLevel = 沿用当前档）
    const confirmed = await harness.command({
      type: "goal_confirm_criteria",
      threadId: "e2e-goal-inbox",
      sessionId,
    });
    const confirmedGoal = confirmed.goal as {
      status?: string;
      acceptance?: { status?: string };
    };
    expect(confirmedGoal.status).toBe("active");
    expect(confirmedGoal.acceptance?.status).toBe("confirmed");

    // kick 起的那一轮跑完（maxAutoTurns=1 → 轮末暂停）
    await harness.waitForGoalTurnFinish();
    const after = await harness.goalState("e2e-goal-inbox", sessionId);
    expect(after.goal?.acceptance?.status).toBe("confirmed");
    expect(after.goal?.status).toBe("paused");

    // 条目已从「待确认」收口；目标因 maxAutoTurns=1 在 kick 轮末暂停，
    // 同一个 goal id 会复用条目并改成「目标已暂停」——断言标题/契约状态，
    // 而不是断言条目消失。
    const inboxAfter = await harness.command({ type: "list_inbox" });
    const itemsAfter = Array.isArray(inboxAfter.items)
      ? (inboxAfter.items as Frame[])
      : [];
    const afterItem = itemsAfter.find((entry) => entry.id === item?.id);
    expect(String(afterItem?.title ?? "")).not.toContain("待确认");
    const afterDetail = await harness.command({
      type: "inbox_item",
      itemId: String(item?.id ?? ""),
    });
    const afterGoalDetail = (
      afterDetail.detail as { kind?: string; goal?: { goal?: Frame } } | undefined
    )?.goal?.goal as { acceptance?: { status?: string } } | undefined;
    expect(afterGoalDetail?.acceptance?.status).toBe("confirmed");
  }, 90_000);

  test("skip 目标 goal_complete 完成 → 再说一句话自动创建新目标", async () => {
    const threadId = "e2e-goal-next";
    const { harness, workspace, sessionId } = await boot({
      threadId,
      router: (body) => {
        const lastUser = lastUserTextOf(body);
        if (toolNamesOf(body).includes("goal_complete") && lastUser.includes("完成目标")) {
          return {
            kind: "tool",
            name: "goal_complete",
            args: {
              goal_id: goalIdOf(body) ?? "",
              summary: "按照目标完成并验证",
            },
          };
        }
        return { kind: "text", text: "ok" };
      },
    });

    await harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "完成目标",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 5,
    });
    const completed = await harness.goalState(threadId, sessionId);
    expect(completed.goal?.status).toBe("complete");
    const firstId = completed.goal?.id;
    expect(firstId).toBeTruthy();

    // 完成态再说一句话：syncGoalOnUserPrompt 应该换成一个新目标，而不是被挡住
    await harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "第二个目标",
      goalMaxAutoTurns: 2,
    });
    const next = await harness.goalState(threadId, sessionId);
    expect(next.goal?.id).not.toBe(firstId);
    expect(next.goal?.objective).toBe("第二个目标");
    expect(["active", "paused"]).toContain(String(next.goal?.status));
  }, 90_000);

  test("运行中排队消息让 goal 在轮边界让位", async () => {
    const threadId = "e2e-goal-queue";
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (lastUserTextOf(body).startsWith("[[goal-continue]]")) {
          return { kind: "text", text: "working", delayMs: 800 };
        }
        return { kind: "text", text: "ok" };
      },
    });

    const first = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "长任务",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 10,
    });
    // 等 goal 的第二轮（续跑注入）真正打到 mock，此时才发插话，确保它进队列
    await mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith("[[goal-continue]]"),
      15_000,
    );
    const second = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "插话：先回答我",
    });
    await Promise.all([first, second]);
    const state = await harness.goalState(threadId, sessionId);
    expect(state.goal?.status).toBe("paused");
    expect(String(state.goal?.pauseReason ?? "")).toContain("user sent a message");
  }, 90_000);

  test("运行中 steer：并入当前轮并暂停目标", async () => {
    const threadId = "e2e-goal-steer";
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (lastUserTextOf(body).startsWith("[[goal-continue]]")) {
          return { kind: "text", text: "working", delayMs: 800 };
        }
        return { kind: "text", text: "ok" };
      },
    });

    const first = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "长任务",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 10,
    });
    await mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith("[[goal-continue]]"),
      15_000,
    );
    const steered = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "插话：先回答我",
      steer: true,
    });
    await Promise.all([first, steered]);
    const state = await harness.goalState(threadId, sessionId);
    expect(state.goal?.status).toBe("paused");
    expect(String(state.goal?.pauseReason ?? "")).toContain("user sent a message");
  }, 90_000);

  test("运行中 Stop：目标暂停且原因是用户中止", async () => {
    const threadId = "e2e-goal-stop";
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (lastUserTextOf(body).startsWith("[[goal-continue]]")) {
          return { kind: "text", text: "working", delayMs: 2_000 };
        }
        return { kind: "text", text: "ok" };
      },
    });

    const first = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "长任务",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 10,
    });
    await mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith("[[goal-continue]]"),
      15_000,
    );
    // abort 没有应答帧：直接发，不等 command
    harness.send({ type: "abort", threadId });
    await first;
    const state = await harness.goalState(threadId, sessionId);
    expect(state.goal?.status).toBe("paused");
    expect(String(state.goal?.pauseReason ?? "")).toContain("aborted");
  }, 90_000);

  test("Stop 冻结队列后点继续：先恢复排队的消息，目标保持让位", async () => {
    const threadId = "e2e-goal-stop-queue";
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (lastUserTextOf(body).startsWith("[[goal-continue]]")) {
          return { kind: "text", text: "working", delayMs: 2_000 };
        }
        return { kind: "text", text: "ok" };
      },
    });

    const first = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "长任务",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 10,
    });
    await mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith("[[goal-continue]]"),
      15_000,
    );
    // 运行中排队一条消息，然后 Stop：队列连同目标一起冻结
    const queued = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "排队消息",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    harness.send({ type: "abort", threadId });
    await first;
    const frozen = await harness.command({
      type: "get_queue_state",
      threadId,
      sessionId,
    });
    const frozenSnapshot = frozen.snapshot as
      | { paused?: boolean; items?: unknown[] }
      | undefined;
    expect(frozenSnapshot?.paused).toBe(true);
    expect(frozenSnapshot?.items?.length).toBe(1);

    // 点「继续目标」：实现会顺手恢复队列并补派发槽，否则排队消息永远冻着
    await harness.command({ type: "goal_resume", threadId, sessionId });
    await queued;
    const drained = await harness.command({
      type: "get_queue_state",
      threadId,
      sessionId,
    });
    const drainedSnapshot = drained.snapshot as
      | { paused?: boolean; items?: unknown[] }
      | undefined;
    expect(drainedSnapshot?.items?.length ?? 0).toBe(0);
    // 用户消息跑完后目标仍让位（要再点一次继续才回到目标）
    const state = await harness.goalState(threadId, sessionId);
    expect(state.goal?.status).toBe("paused");
  }, 90_000);

  test("手动暂停的队列：点继续目标不替用户恢复队列", async () => {
    const threadId = "e2e-goal-manual-queue";
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (lastUserTextOf(body).startsWith("[[goal-continue]]")) {
          return { kind: "text", text: "working", delayMs: 2_000 };
        }
        return { kind: "text", text: "ok" };
      },
    });

    const first = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "长任务",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 10,
    });
    await mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith("[[goal-continue]]"),
      15_000,
    );
    // 排队一条消息，然后用户手动暂停队列（不是 Stop）
    harness.send({
      type: "prompt",
      threadId,
      sessionId,
      cwd: workspace,
      text: "排队消息",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await harness.command({ type: "queue_pause", threadId });
    harness.send({ type: "abort", threadId });
    await first;

    const frozen = await harness.command({
      type: "get_queue_state",
      threadId,
      sessionId,
    });
    const frozenSnapshot = frozen.snapshot as
      | { paused?: boolean; items?: unknown[] }
      | undefined;
    expect(frozenSnapshot?.paused).toBe(true);
    expect(frozenSnapshot?.items?.length).toBe(1);

    // 点「继续目标」：只自动恢复 Stop 冻结的队列；手动暂停必须保持不动
    await harness.command({ type: "goal_resume", threadId, sessionId });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const after = await harness.command({
      type: "get_queue_state",
      threadId,
      sessionId,
    });
    const afterSnapshot = after.snapshot as
      | { paused?: boolean; items?: unknown[] }
      | undefined;
    expect(afterSnapshot?.paused).toBe(true);
    expect(afterSnapshot?.items?.length).toBe(1);
    const state = await harness.goalState(threadId, sessionId);
    expect(state.goal?.status).toBe("paused");
  }, 90_000);

  test("连续工具调用后完成目标：不重放已排队的 [[goal-continue]]（followUp 不堆积）", async () => {
    const threadId = "e2e-goal-no-backlog";
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (lastUserTextOf(body).startsWith("[[goal-continue]]")) {
          return { kind: "text", text: "stale continue replayed" };
        }
        const assistantCount = messagesOf(body).filter(
          (m) => m.role === "assistant",
        ).length;
        if (assistantCount < 3) {
          return { kind: "tool", name: "bash", args: { command: "echo step" } };
        }
        return {
          kind: "tool",
          name: "goal_complete",
          args: { goal_id: goalIdOf(body) ?? "", summary: "全部完成" },
        };
      },
    });

    await harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "多轮工具调用后完成",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 20,
    });
    const state = await harness.goalState(threadId, sessionId);
    expect(state.goal?.status).toBe("complete");

    // 留出窗口，确认完成之后 agent 循环不会再把历史续跑当成新一轮输入消费
    await new Promise((resolve) => setTimeout(resolve, 700));
    const replayed = mock.requests.filter((body) =>
      lastUserTextOf(body).startsWith("[[goal-continue]]"),
    );
    expect(replayed).toHaveLength(0);
  }, 90_000);

  test("运行中切出 goal 档：待发的 [[goal-continue]] 被丢弃，不在 agent 档继续续跑", async () => {
    const threadId = "e2e-goal-mode-exit";
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (lastUserTextOf(body).startsWith("[[goal-continue]]")) {
          return { kind: "text", text: "stale continue replayed" };
        }
        const assistantCount = messagesOf(body).filter(
          (m) => m.role === "assistant",
        ).length;
        if (assistantCount === 0) {
          return {
            kind: "tool",
            name: "bash",
            args: { command: "echo step-1" },
            delayMs: 300,
          };
        }
        if (assistantCount === 1) {
          // 第二轮响应故意延迟，给切档命令留出窗口（此时第一条续跑已入队）
          return {
            kind: "tool",
            name: "bash",
            args: { command: "echo step-2" },
            delayMs: 600,
          };
        }
        return { kind: "text", text: "工具做完了" };
      },
    });

    const promptDone = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "长任务",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 10,
    });
    await mock.waitForRequest(
      (body) =>
        !lastUserTextOf(body).startsWith("[[goal-continue]]") &&
        messagesOf(body).filter((m) => m.role === "assistant").length === 1,
      15_000,
    );
    await harness.command({
      type: "set_mode",
      threadId,
      sessionId,
      mode: "agent",
      approvalLevel: "auto",
    });
    await promptDone;
    const state = await harness.goalState(threadId, sessionId);
    expect(state.goal?.status).toBe("paused");

    await new Promise((resolve) => setTimeout(resolve, 500));
    const replayed = mock.requests.filter((body) =>
      lastUserTextOf(body).startsWith("[[goal-continue]]"),
    );
    expect(replayed).toHaveLength(0);
  }, 90_000);

  test("运行中清除目标：立即终止当前轮，不再继续干活", async () => {
    const threadId = "e2e-goal-clear-running";
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (lastUserTextOf(body).startsWith("[[goal-continue]]")) {
          return { kind: "text", text: "continue", delayMs: 200 };
        }
        // 持续返回工具调用：不主动停的模型，靠 clear 必须能把它从当前轮里截停
        return {
          kind: "tool",
          name: "bash",
          args: { command: "echo step" },
          delayMs: 300,
        };
      },
    });

    const running = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "长任务",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 20,
    });
    await mock.waitForRequest(
      (body) => toolNamesOf(body).length > 0 && lastUserTextOf(body) === "长任务",
      15_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    const cleared = await harness.command({ type: "goal_clear", threadId, sessionId });
    expect(cleared.goal).toBeNull();
    await running;
    const state = await harness.goalState(threadId, sessionId);
    expect(state.goal).toBeNull();
    const requestsAfterClear = mock.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(mock.requests.length).toBe(requestsAfterClear);
  }, 90_000);

  test("agent 档里点继续：切回目标模式并真正驱动目标", async () => {
    const threadId = "e2e-goal-resume-from-agent";
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (lastUserTextOf(body).startsWith("[[goal-continue]]")) {
          return { kind: "text", text: "继续干活" };
        }
        return { kind: "text", text: "ok" };
      },
    });

    await harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "一轮目标",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 1,
    });
    let state = await harness.goalState(threadId, sessionId);
    expect(state.goal?.status).toBe("paused");

    await harness.command({
      type: "set_mode",
      threadId,
      sessionId,
      mode: "agent",
      approvalLevel: "auto",
    });
    const before = await harness.command({ type: "get_planning_state", threadId, sessionId });
    expect(before.mode).toBe("agent");

    await harness.command({ type: "goal_resume", threadId, sessionId });
    await harness.waitForGoalTurnFinish();
    state = await harness.goalState(threadId, sessionId);
    expect(state.goal?.status).toBe("paused");
    const after = await harness.command({ type: "get_planning_state", threadId, sessionId });
    expect(after.mode).toBe("goal");
    expect(
      mock.requests.some((body) => lastUserTextOf(body).startsWith("[[goal-continue]]")),
    ).toBe(true);
  }, 90_000);

  test("agent 档在飞轮次里点继续：轮中切回目标模式，轮末接续目标而不是卡在 active", async () => {
    const threadId = "e2e-goal-resume-busy-agent";
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (lastUserTextOf(body).startsWith("[[goal-continue]]")) {
          return { kind: "text", text: "继续干活" };
        }
        if (lastUserTextOf(body) === "闲聊天") {
          return { kind: "text", text: "陪聊回复", delayMs: 800 };
        }
        return { kind: "text", text: "ok" };
      },
    });

    await harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "一轮目标",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 1,
    });
    await harness.command({
      type: "set_mode",
      threadId,
      sessionId,
      mode: "agent",
      approvalLevel: "auto",
    });

    const chat = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "闲聊天",
    });
    await mock.waitForRequest((body) => lastUserTextOf(body) === "闲聊天", 15_000);
    // 在 agent 轮还在飞时点继续：kickGoalLoop 必须先把档位切回 goal（热换上下文），
    // 否则这一轮 turn_end 不走 goal 续跑判定，目标会停在 active 却没人驱动
    await harness.command({ type: "goal_resume", threadId, sessionId });
    await chat;

    // 轮末进了 goal 判定：轮次清零后的这一轮撞上 maxAutoTurns=1 再次暂停（证明真的接续了）
    const state = await harness.goalState(threadId, sessionId);
    expect(state.goal?.status).toBe("paused");
    expect(String(state.goal?.pauseReason ?? "")).toContain("turn limit");
    const planning = await harness.command({ type: "get_planning_state", threadId, sessionId });
    expect(planning.mode).toBe("goal");
  }, 90_000);

  test("独立 verifier 未通过时拒绝完成并带 nextAction 续跑，通过后才 complete", async () => {
    const threadId = "e2e-goal-verifier-gate";
    const isVerifierRequest = (body: Body) =>
      systemTextOf(body).includes("independent completion verifier");
    let verifierCalls = 0;
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (isVerifierRequest(body)) {
          verifierCalls += 1;
          return {
            kind: "text",
            text: JSON.stringify(
              verifierCalls === 1
                ? {
                    passed: false,
                    reason: "README 缺少 API 章节",
                    nextAction: "补 README 的 API 章节",
                  }
                : { passed: true, reason: "全部完成", nextAction: "" },
            ),
          };
        }
        const lastUser = lastUserTextOf(body);
        if (lastUser.startsWith("[[goal-continue]]")) {
          return {
            kind: "tool",
            name: "goal_complete",
            args: { goal_id: goalIdOf(body) ?? "", summary: "补好了" },
          };
        }
        if (lastUser === "把 README 补全") {
          // 第一次被 verifier 拒后模型收到 toolResult：回一句自然收尾，让 turn_end
          // 注入带 nextAction 的续跑消息；下一轮再调 goal_complete。
          if (messagesOf(body).some((m) => m.role === "tool")) {
            return { kind: "text", text: "好的，我去补上。" };
          }
          return {
            kind: "tool",
            name: "goal_complete",
            args: { goal_id: goalIdOf(body) ?? "", summary: "做完了" },
          };
        }
        return { kind: "text", text: "ok" };
      },
    });

    await harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "把 README 补全",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 10,
    });
    const state = (await harness.goalState(threadId, sessionId)) as unknown as {
      goal: {
        status?: string;
        verifications?: Array<{
          iteration: number;
          status: string;
          passed: boolean;
          reason: string;
          nextAction?: string;
          anchorSeq?: number;
        }>;
      } | null;
    };
    expect(state.goal?.status).toBe("complete");
    expect(state.goal?.verifications?.length).toBe(2);
    expect(state.goal?.verifications?.[0]).toMatchObject({
      iteration: 1,
      status: "notSatisfied",
      passed: false,
      reason: "README 缺少 API 章节",
      nextAction: "补 README 的 API 章节",
    });
    expect(state.goal?.verifications?.[1]).toMatchObject({
      iteration: 2,
      status: "passed",
      passed: true,
    });
    expect(verifierCalls).toBe(2);
    const verifierRequests = mock.requests.filter(isVerifierRequest);
    expect(verifierRequests).toHaveLength(2);
    expect(verifierRequests.every((body) => toolNamesOf(body).length === 0)).toBe(true);
    // 续跑注入必须带 verifier 的 nextAction（不是空泛的「继续」）
    const continueRequest = mock.requests.find((body) =>
      lastUserTextOf(body).startsWith("[[goal-continue]]"),
    );
    expect(continueRequest).toBeTruthy();
    expect(JSON.stringify(continueRequest)).toContain("补 README 的 API 章节");

    // 持久化 + 时间线：两条验收记录分别落成 goal_verification 行，快照按 seq
    // 归并成 goalVerification 消息，get_history 历史重建同构注入 data part
    const snap = await harness.command({ type: "thread_snapshot", sessionId });
    const snapMessages = (snap.snapshot as { messages: Array<Record<string, unknown>> })
      .messages;
    const snapVerifications = snapMessages.filter((m) => m.role === "goalVerification");
    expect(
      snapVerifications.map((m) => [m.iteration, m.status, m.passed]),
    ).toEqual([
      [1, "notSatisfied", false],
      [2, "passed", true],
    ]);
    expect(snapVerifications[0]?.nextAction).toBe("补 README 的 API 章节");
    // 验收锚点指向触发 goal_complete 的那条 assistant 消息 seq（真实 run 的
    // jsonlSeq 预取正确性：两条验收分别锚到两次工具调用所在消息）
    const completeCallSeqs = snapMessages
      .filter(
        (m) =>
          m.role === "assistant" &&
          Array.isArray(m.content) &&
          (m.content as Array<Record<string, unknown>>).some(
            (p) => p?.type === "toolCall" && p?.name === "goal_complete",
          ),
      )
      .map((m) => m.__seq as number | undefined);
    expect(completeCallSeqs).toHaveLength(2);
    expect(state.goal?.verifications?.map((v) => v.anchorSeq)).toEqual(
      completeCallSeqs,
    );

    const hist = (await harness.command({
      type: "get_history",
      sessionId,
    })) as unknown as {
      messages: Array<{ parts: Array<Record<string, unknown>> }>;
    };
    const historyVerifications = hist.messages
      .flatMap((m) => m.parts)
      .filter((p) => p.type === "data-goal-verification")
      .map((p) => (p.data as { status?: string; iteration?: number }));
    expect(historyVerifications).toEqual([
      expect.objectContaining({ iteration: 1, status: "notSatisfied" }),
      expect.objectContaining({ iteration: 2, status: "passed" }),
    ]);
  }, 90_000);

  test("verifier 坏 JSON fail-open：保留证据门槛结果完成并记录 failedOpen", async () => {
    const threadId = "e2e-goal-verifier-fail-open";
    const isVerifierRequest = (body: Body) =>
      systemTextOf(body).includes("independent completion verifier");
    const { harness, workspace, sessionId } = await boot({
      threadId,
      router: (body) => {
        if (isVerifierRequest(body)) {
          return { kind: "text", text: "this is not json" };
        }
        if (lastUserTextOf(body) === "完成目标") {
          return {
            kind: "tool",
            name: "goal_complete",
            args: { goal_id: goalIdOf(body) ?? "", summary: "做完了" },
          };
        }
        return { kind: "text", text: "ok" };
      },
    });
    await harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "完成目标",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 5,
    });
    const state = (await harness.goalState(threadId, sessionId)) as unknown as {
      goal: {
        status?: string;
        verifications?: Array<{ iteration: number; status: string; passed: boolean; reason: string }>;
      } | null;
    };
    expect(state.goal?.status).toBe("complete");
    expect(state.goal?.verifications).toHaveLength(1);
    expect(state.goal?.verifications?.[0]).toMatchObject({
      iteration: 1,
      status: "failedOpen",
      passed: true,
    });
    expect(state.goal?.verifications?.[0]?.reason).toContain("valid JSON");
  }, 90_000);

  test("verifier 运行中 Stop：目标暂停，不会被标记为完成", async () => {
    const threadId = "e2e-goal-verifier-stop";
    const isVerifierRequest = (body: Body) =>
      systemTextOf(body).includes("independent completion verifier");
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (isVerifierRequest(body)) {
          return {
            kind: "text",
            text: JSON.stringify({ passed: true, reason: "done", nextAction: "" }),
            delayMs: 2_000,
          };
        }
        if (lastUserTextOf(body) === "完成目标") {
          return {
            kind: "tool",
            name: "goal_complete",
            args: { goal_id: goalIdOf(body) ?? "", summary: "做完了" },
          };
        }
        return { kind: "text", text: "ok" };
      },
    });
    const running = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "完成目标",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 5,
    });
    await mock.waitForRequest(isVerifierRequest, 15_000);
    harness.send({ type: "abort", threadId });
    await running;
    const state = await harness.goalState(threadId, sessionId);
    expect(state.goal?.status).toBe("paused");
    expect(String(state.goal?.pauseReason ?? "")).toContain("aborted");
  }, 90_000);
});

describe("goal 目标分叉（e2e）", () => {
  test("运行中 fork：子会话继承目标但降级暂停，不自动发起模型请求", async () => {
    const threadId = "e2e-goal-fork-active";
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        const lastUser = lastUserTextOf(body);
        if (lastUser.startsWith("[[goal-continue]]")) {
          return { kind: "text", text: "继续干活", delayMs: 2_000 };
        }
        if (lastUser === "分叉目标") return { kind: "text", text: "先做一半" };
        return { kind: "text", text: "ok" };
      },
    });

    // 目标模式下 prompt 的 finish 在整条目标暂停/完成时才回来：不能先 await，
    // 否则等到续跑循环自然停住再分叉，快照里已经是 pause 而不是运行中。
    const first = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "分叉目标",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 10,
    });
    await mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith("[[goal-continue]]"),
      15_000,
    );
    const forked = await harness.command({
      type: "fork_session",
      sessionId,
    });
    const forkId = forked.sessionId as string;

    // 收尾源会话，避免测试结束时仍有在飞请求
    harness.send({ type: "abort", threadId });
    await first;
    const sourceState = await harness.goalState(threadId, sessionId);
    expect(sourceState.goal?.status).toBe("paused");
    expect(String(sourceState.goal?.pauseReason ?? "")).toContain("aborted");

    const requestsBefore = mock.requests.length;
    const child = (await harness.command({
      type: "get_goal_state",
      threadId: "thread-fork-goal-child",
      sessionId: forkId,
    })) as {
      goal: { status?: string; pauseReason?: string } | null;
    };
    expect(child.goal?.status).toBe("paused");
    expect(String(child.goal?.pauseReason ?? "")).toContain("session forked");

    // 子会话没有自动 kick 目标循环
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(mock.requests.length).toBe(requestsBefore);

    // 子会话历史里同样带上目标验收时间线（若本轮没产生验收则为空，不报错）
    const childSnap = await harness.command({
      type: "thread_snapshot",
      sessionId: forkId,
    });
    expect(
      (childSnap.snapshot as { messages: unknown[] }).messages.length,
    ).toBeGreaterThan(0);
  }, 90_000);

  test("完成态 fork：子会话保留 complete 与验收记录，快照重建验收分隔线", async () => {
    const threadId = "e2e-goal-fork-complete";
    const isVerifierRequest = (body: Body) =>
      systemTextOf(body).includes("independent completion verifier");
    const { harness, workspace, sessionId, mock } = await boot({
      threadId,
      router: (body) => {
        if (isVerifierRequest(body)) {
          return {
            kind: "text",
            text: JSON.stringify({ passed: true, reason: "全部完成", nextAction: "" }),
          };
        }
        if (lastUserTextOf(body) === "完成目标") {
          return {
            kind: "tool",
            name: "goal_complete",
            args: { goal_id: goalIdOf(body) ?? "", summary: "做完了" },
          };
        }
        return { kind: "text", text: "ok" };
      },
    });

    await harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "完成目标",
      goalAcceptanceMode: "skip",
      goalMaxAutoTurns: 5,
    });
    const sourceState = await harness.goalState(threadId, sessionId);
    expect(sourceState.goal?.status).toBe("complete");

    const forked = await harness.command({ type: "fork_session", sessionId });
    const forkId = forked.sessionId as string;

    const requestsBefore = mock.requests.length;
    const child = (await harness.command({
      type: "get_goal_state",
      threadId: "thread-fork-goal-complete-child",
      sessionId: forkId,
    })) as {
      goal: {
        status?: string;
        completionSummary?: string;
        verifications?: Array<{ status?: string; reason?: string }>;
      } | null;
    };
    expect(child.goal?.status).toBe("complete");
    expect(child.goal?.completionSummary).toBe("做完了");
    expect(child.goal?.verifications).toHaveLength(1);
    expect(child.goal?.verifications?.[0]).toMatchObject({
      status: "passed",
      reason: "全部完成",
    });
    // 完成态不会自动起轮
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(mock.requests.length).toBe(requestsBefore);

    const childSnap = await harness.command({
      type: "thread_snapshot",
      sessionId: forkId,
    });
    const snapshot = childSnap.snapshot as {
      messages: Array<Record<string, unknown>>;
    };
    const dividers = snapshot.messages.filter(
      (m) => m.role === "goalVerification",
    );
    expect(dividers).toHaveLength(1);
    expect(dividers[0]).toMatchObject({
      status: "passed",
      passed: true,
      reason: "全部完成",
    });
  }, 90_000);
});

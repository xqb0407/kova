/**
 * e2e 共用脚手架（协议级）：
 * - startMockProvider：本地脚本化 OpenAI 兼容端点，按请求内容回放文本/工具调用；
 * - SidecarHarness：真 sidecar 进程 + stdio NDJSON 命令/帧等待；
 * - bootAgentSession：临时数据目录 + mock 模型注册 + 会话创建 + agent/auto 档。
 *
 * 与 goal-mode.e2e.test.ts 同款实现；抽出来给新 e2e 复用，老测试保持原样。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, realpathSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Frame = Record<string, unknown>;
export type Body = Record<string, unknown>;

export type MockReply =
  | { kind: "text"; text: string; delayMs?: number }
  | { kind: "tool"; name: string; args: Record<string, unknown>; delayMs?: number }
  /** 模拟上游流被掐断：发半截文本/工具调用后直接 [DONE]，不带 finish_reason */
  | {
      kind: "stream-end";
      text?: string;
      tool?: { name: string; args: Record<string, unknown> };
      delayMs?: number;
    };

export type MockProvider = {
  baseUrl: string;
  requests: Body[];
  waitForRequest: (predicate: (body: Body) => boolean, timeoutMs: number) => Promise<Body>;
  close: () => void;
};

export const textOf = (content: unknown): string => {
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

export const messagesOf = (
  body: Body,
): Array<{ role?: string; content?: unknown }> =>
  Array.isArray(body.messages)
    ? (body.messages as Array<{ role?: string; content?: unknown }>)
    : [];

export const lastUserTextOf = (body: Body): string => {
  const users = messagesOf(body).filter((message) => message.role === "user");
  return textOf(users.at(-1)?.content);
};

export const toolNamesOf = (body: Body): string[] =>
  Array.isArray(body.tools)
    ? (body.tools as Array<{ function?: { name?: unknown } }>)
        .map((tool) => tool?.function?.name)
        .filter((name): name is string => typeof name === "string")
    : [];

/** 最后一条消息是不是 tool 结果（= 本轮工具刚执行完，该回文本了） */
export const lastMessageIsToolResult = (body: Body): boolean =>
  messagesOf(body).at(-1)?.role === "tool";

export const lastToolResultText = (body: Body): string => {
  const last = messagesOf(body).at(-1);
  return last?.role === "tool" ? textOf(last.content) : "";
};

export function startMockProvider(
  router: (body: Body) => MockReply,
): Promise<MockProvider> {
  const requests: Body[] = [];
  const waiters = new Set<() => void>();
  let requestSeq = 0;

  const writeReply = (
    res: import("node:http").ServerResponse,
    body: Body,
    reply: MockReply,
  ) => {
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
    if (reply.kind === "stream-end") {
      if (reply.text) {
        res.write(
          `data: ${JSON.stringify(
            chunk({ role: "assistant", content: reply.text }, null),
          )}\n\n`,
        );
      }
      if (reply.tool) {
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
                      name: reply.tool.name,
                      arguments: JSON.stringify(reply.tool.args),
                    },
                  },
                ],
              },
              null,
            ),
          )}\n\n`,
        );
      }
    } else if (reply.kind === "tool") {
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

  const server: Server = createServer((req, res) => {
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

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
        close: () => {
          try {
            server.close();
          } catch {
            /* 已关闭 */
          }
        },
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

export class SidecarHarness {
  private child!: ChildProcessWithoutNullStreams;
  private buffer = "";
  private frames: Frame[] = [];
  private stderrTail = "";
  private seq = 0;
  private waiters = new Set<() => void>();

  async start(
    cwd: string,
    options: { library: string; taskCwd: string; localTools?: boolean },
  ): Promise<void> {
    const entry = join(import.meta.dir, "..", "..", "src", "index.ts");
    this.child = spawn(process.execPath, [entry], {
      cwd,
      env: {
        ...process.env,
        PI_DB_PATH: join(cwd, "state.db"),
        PI_TASK_CWD: options.taskCwd,
        PI_LIBRARY_ROOT: options.library,
        // 触发器清单也放临时目录：绝不能读写开发者本机 ~/.kova 的真实排期
        PI_TRIGGERS_PATH: join(cwd, "triggers.json"),
        PI_LOG_LEVEL: "error",
        ...(options.localTools ? { PI_LOCAL_TOOLS: "1" } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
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

  stop(): void {
    try {
      this.child?.kill("SIGKILL");
    } catch {
      /* 已退出 */
    }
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
        continue; // 非 JSON 诊断输出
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

  /** 已收到的全部帧快照（负向断言用：确认某类帧没有出现） */
  framesSnapshot(): readonly Frame[] {
    return this.frames;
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
      60_000,
      `prompt finish (${input.text})`,
    );
    if (frame.type === "error") {
      throw new Error(`prompt failed: ${String(frame.errorText)}`);
    }
  }
}

export type BootedAgent = {
  root: string;
  workspace: string;
  library: string;
  mock: MockProvider;
  harness: SidecarHarness;
  sessionId: string;
};

/** 起 sidecar + mock provider + 注册模型 + 建会话，切到 agent / auto 档 */
export async function bootAgentSession(options: {
  threadId: string;
  router: (body: Body) => MockReply;
  prefix?: string;
  /** 默认 auto（e2e 不等审批）；ask 用来验证审批卡链路 */
  approvalLevel?: "auto" | "ask" | "workspace-write" | "auto-edit" | "review";
  /** sidecar 启动前播种资料库（索引在启动/发送前重建，必须提前落盘） */
  seedLibrary?: (library: string) => void;
  /** 建会话前播种工作区（DESIGN.md / AGENTS.md 等提示词输入必须提前落盘） */
  seedWorkspace?: (workspace: string) => void;
  /** 无宿主直跑时挂进程内工具执行器（bash/read/write/edit）；默认不挂 */
  localTools?: boolean;
}): Promise<BootedAgent> {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), options.prefix ?? "kova-kb-e2e-")),
  );
  const workspace = join(root, "workspace");
  const library = join(root, "library");
  mkdirSync(workspace, { recursive: true });
  options.seedWorkspace?.(workspace);
  mkdirSync(library, { recursive: true });
  options.seedLibrary?.(library);

  const mock = await startMockProvider(options.router);
  const harness = new SidecarHarness();
  await harness.start(root, {
    library,
    taskCwd: join(root, "task-workspace"),
    localTools: options.localTools,
  });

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
  if (!provider) throw new Error("mock provider registration failed");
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
  if (!sessionId) throw new Error("new_session returned no sessionId");
  await harness.command({
    type: "set_mode",
    threadId: options.threadId,
    sessionId,
    mode: "agent",
    approvalLevel: options.approvalLevel ?? "auto",
  });

  return { root, workspace, library, mock, harness, sessionId };
}

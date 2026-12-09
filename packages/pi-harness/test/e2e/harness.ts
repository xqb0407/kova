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

/**
 * standalone e2e 不继承的环境变量：逐项路径覆盖与运行形态开关。清掉之后
 * 所有路径只由 --data-dir 推导，测试覆盖的才是真实默认行为。
 */
export const STANDALONE_CLEARED_ENV = [
  "PI_SESSIONS_DIR",
  "KOVA_SESSIONS_DIR",
  "PI_DB_PATH",
  "PI_TASK_CWD",
  "PI_LIBRARY_ROOT",
  "PI_IDENTITY_DIR",
  "PI_MEMORY_DIR",
  "PI_CHECKPOINT_DIR",
  "PI_TRIGGERS_PATH",
  "PI_MCP_TASKS_PATH",
  "PI_SKILLS_DIR",
  "PI_PLUGINS_DIR",
  "PI_DESIGN_MD_DIR",
  "KOVA_DATA_DIR",
  "KOVA_STANDALONE_DATA_DIR",
  "KOVA_ACP",
  "KOVA_ACP_DATA_DIR",
  "PI_LOCAL_TOOLS",
] as const;

type StartOptions = {
  library: string;
  taskCwd: string;
  localTools?: boolean;
  /** --standalone：无宿主自包含模式（本地 SQLite + local-host + 数据目录隔离） */
  standalone?: boolean;
  /** standalone 数据目录；缺省 <cwd>/standalone-data，保证所有落盘都在临时目录内 */
  dataDir?: string;
  /** 自定义入口（默认 src/main.ts） */
  entry?: string;
  /** 追加/覆盖环境变量（在脚手架的隔离变量之后生效） */
  extraEnv?: NodeJS.ProcessEnv;
};

export type ExitInfo = { code: number | null; signal: NodeJS.Signals | null };

export class SidecarHarness {
  private child!: ChildProcessWithoutNullStreams;
  private lastStart: { cwd: string; options: StartOptions } | null = null;
  private exitInfo: ExitInfo | null = null;
  private exitWaiters = new Set<() => void>();
  private buffer = "";
  private frames: Frame[] = [];
  private stderrTail = "";
  private seq = 0;
  private waiters = new Set<() => void>();

  async start(cwd: string, options: StartOptions): Promise<void> {
    this.lastStart = { cwd, options };
    this.spawnAndAttach();
    await this.waitFor(
      (frame) => frame.type === "pi_restarted",
      20_000,
      "pi_restarted",
    );
  }

  /**
   * 按上一次 start 的参数重启（同一数据目录），等新进程的 pi_restarted。
   * 用于验证跨重启持久化与退出语义；旧进程的帧快照会被清空。
   */
  async restart(): Promise<void> {
    if (!this.lastStart) throw new Error("restart() 需要先 start()");
    if (this.exitInfo === null) throw new Error("restart() 前旧进程必须已退出（先 stop()）");
    this.exitInfo = null;
    this.frames = [];
    this.buffer = "";
    this.stderrTail = "";
    this.spawnAndAttach();
    await this.waitFor(
      (frame) => frame.type === "pi_restarted",
      20_000,
      "pi_restarted after restart",
    );
  }

  /** 给子进程发信号（验 SIGINT/SIGTERM 的优雅退出） */
  signal(sig: NodeJS.Signals): void {
    this.child.kill(sig);
  }

  /** 等子进程退出并拿到退出信息（已退出则立即返回） */
  async exited(timeoutMs = 15_000): Promise<ExitInfo> {
    if (this.exitInfo) return this.exitInfo;
    return new Promise<ExitInfo>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.exitWaiters.delete(wake);
        reject(new Error(`timed out waiting for sidecar exit\nstderr:\n${this.stderrTail}`));
      }, timeoutMs);
      const wake = () => {
        if (!this.exitInfo) return;
        clearTimeout(timer);
        this.exitWaiters.delete(wake);
        resolve(this.exitInfo);
      };
      this.exitWaiters.add(wake);
    });
  }

  private spawnAndAttach(): void {
    const { cwd, options } = this.lastStart!;
    const entry = options.entry ?? join(import.meta.dir, "..", "..", "src", "main.ts");
    const dataDir = options.dataDir ?? join(cwd, "standalone-data");
    const args = [entry];
    if (options.standalone) {
      args.push("--standalone", "--data-dir", dataDir);
    }
    const env: NodeJS.ProcessEnv = { ...process.env, PI_LOG_LEVEL: "error" };
    if (options.standalone) {
      // standalone 的各路径由 --data-dir 推导：逐项覆盖变量一律不传（连同开发机
      // shell 里可能残留的一并清掉），让测试覆盖真实的默认推导链。
      for (const key of STANDALONE_CLEARED_ENV) delete env[key];
      // 默认数据根是 ~/.kova/standalone：把 HOME 也指到临时目录，推导链万一
      // 回退到主目录时也不会碰真实用户目录，且共享凭据文件必然不存在。
      env.HOME = join(cwd, "home");
      env.USERPROFILE = join(cwd, "home");
      env.KOVA_CREDENTIALS_FILE = join(cwd, "no-shared-credentials.json");
    } else {
      Object.assign(env, {
        PI_DB_PATH: join(cwd, "state.db"),
        PI_TASK_CWD: options.taskCwd,
        PI_LIBRARY_ROOT: options.library,
        // 触发器清单也放临时目录：绝不能读写开发者本机 ~/.kova 的真实排期
        PI_TRIGGERS_PATH: join(cwd, "triggers.json"),
        // 身份/记忆/技能/插件/设计主题/检查点/MCP 任务同样钉在临时目录，
        // 避免 standalone 与其他 e2e 读到开发机真实 ~/.kova。
        PI_IDENTITY_DIR: join(cwd, "identity"),
        PI_MEMORY_DIR: join(cwd, "memory"),
        PI_CHECKPOINT_DIR: join(cwd, "checkpoints"),
        PI_MCP_TASKS_PATH: join(cwd, "mcp-tasks.json"),
        PI_SKILLS_DIR: join(cwd, "skills"),
        PI_PLUGINS_DIR: join(cwd, "plugins"),
        PI_DESIGN_MD_DIR: join(cwd, "design-md"),
      });
      if (options.localTools) env.PI_LOCAL_TOOLS = "1";
    }
    Object.assign(env, options.extraEnv);
    this.child = spawn(process.execPath, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.on("exit", (code, signal) => {
      this.exitInfo = { code, signal };
      for (const wake of this.exitWaiters) wake();
      this.exitWaiters.clear();
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk.toString()));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-4000);
    });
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
    /** prompt 附件（与前端协议同形：{name,mimeType,data|path}） */
    attachments?: Array<Record<string, unknown>>;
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
  /** standalone 数据目录（仅 standalone 模式有值） */
  dataDir?: string;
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
  /** --standalone：无宿主自包含模式（会自动安装 local-host） */
  standalone?: boolean;
  /** 追加/覆盖子进程环境变量（透传给 SidecarHarness.start） */
  extraEnv?: NodeJS.ProcessEnv;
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
  const dataDir = options.standalone ? join(root, "standalone-data") : undefined;
  await harness.start(root, {
    library,
    taskCwd: join(root, "task-workspace"),
    localTools: options.localTools,
    standalone: options.standalone,
    dataDir,
    extraEnv: options.extraEnv,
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

  return { root, workspace, library, dataDir, mock, harness, sessionId };
}

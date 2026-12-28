/**
 * KovaClient 端到端测试：同一套 SDK 分别走 stdio（spawn --standalone）与
 * ws（--serve 服务端），覆盖会话/流式 prompt/审批/提问/abort/历史恢复、
 * 双客户端广播与 WS 断线重连。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, createConnection, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  KovaClient,
  StdioTransport,
  WsTransport,
  type ClientTransport,
  type PromptEvent,
  type PromptRun,
} from "../src/index";
import {
  demoRouter,
  startMockProvider,
  type MockProvider,
  type MockRouter,
} from "../../../examples/mock-provider.ts";

const CLEARED_ENV = [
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
  "KOVA_SERVER_TOKEN",
  "KOVA_SERVER_ALLOW_ADMIN",
  "KOVA_SERVE",
  "KOVA_ACP",
  "KOVA_ACP_DATA_DIR",
  "PI_LOCAL_TOOLS",
];

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLEARED_ENV) delete env[key];
  env.HOME = root;
  env.USERPROFILE = root;
  env.KOVA_CREDENTIALS_FILE = join(root, "no-shared-credentials.json");
  env.PI_LOG_LEVEL = "error";
  return env;
}

function messageText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages)
    ? (body.messages as Array<{ role?: string; content?: unknown }>)
    : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== "user") continue;
    const content = messages[i]?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) =>
          part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
            ? (part as { text: string }).text
            : "",
        )
        .join("\n");
    }
  }
  return "";
}

/** 带慢响应的 demo 路由（用于 abort / mid-turn 断线场景） */
const slowAwareRouter: MockRouter = (body) => {
  const messages = Array.isArray(body.messages)
    ? (body.messages as Array<{ role?: string }>)
    : [];
  const hasToolResult = messages.at(-1)?.role === "tool";
  if (!hasToolResult && /\bmid-disconnect\b/i.test(messageText(body))) {
    return { kind: "text", text: "late reply after disconnect", delayMs: 1200 };
  }
  if (!hasToolResult && /\bslow\b/i.test(messageText(body))) {
    return { kind: "text", text: "slow reply", delayMs: 5000 };
  }
  return demoRouter(body);
};

type PromptSummary = {
  text: string;
  toolInputs: Array<{ name?: string; input?: unknown }>;
  toolOutputs: string[];
  approvals: number;
  questions: number;
  events: PromptEvent[];
};

async function drivePrompt(
  client: KovaClient,
  run: PromptRun,
  session: { sessionId: string; threadId: string },
): Promise<PromptSummary> {
  const summary: PromptSummary = {
    text: "",
    toolInputs: [],
    toolOutputs: [],
    approvals: 0,
    questions: 0,
    events: [],
  };
  for await (const event of run) {
    summary.events.push(event);
    switch (event.type) {
      case "text-delta":
        summary.text += event.delta;
        break;
      case "tool-input":
        summary.toolInputs.push({ name: event.toolName, input: event.input });
        break;
      case "tool-output":
        summary.toolOutputs.push(String(event.output ?? ""));
        break;
      case "approval": {
        summary.approvals += 1;
        await client.confirmTool({
          approvalId: String(event.data.approvalId ?? ""),
          approved: true,
          threadId: session.threadId,
          sessionId: session.sessionId,
        });
        break;
      }
      case "question": {
        summary.questions += 1;
        await client.answerQuestion({
          questionId: String(event.data.questionId ?? ""),
          answers: [{ questionId: "q-0", selectedIds: ["o-1"] }],
        });
        break;
      }
      case "error":
        summary.events.push(event);
        break;
      default:
        break;
    }
  }
  const result = await run.final;
  if (!result.ok) {
    throw new Error(`prompt failed: ${result.errorText ?? "unknown"}`);
  }
  return summary;
}

async function configureMock(client: KovaClient, mock: MockProvider): Promise<void> {
  const added = await client.addCustomProvider({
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
  await client.setModel({ provider: added.provider, modelId: "mock-model" });
}

const cleanups: Array<() => void | Promise<void>> = [];
afterAll(async () => {
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
});

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ensureDir(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

type TcpProxy = {
  port: number;
  cutAll: () => void;
  close: () => Promise<void>;
};

/** 透明 TCP 代理：可以主动切掉全部在连连接，模拟 WS 断线而服务端进程仍在跑 */
async function startTcpProxy(targetPort: number): Promise<TcpProxy> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    const upstream = createConnection({ host: "127.0.0.1", port: targetPort });
    sockets.add(client);
    sockets.add(upstream);
    const drop = (): void => {
      sockets.delete(client);
      sockets.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", drop);
    upstream.on("error", drop);
    client.on("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      client.destroy();
    });
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    cutAll: () => {
      for (const s of [...sockets]) {
        try {
          s.destroy();
        } catch {
          /* ignore */
        }
      }
      sockets.clear();
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const s of [...sockets]) {
          try {
            s.destroy();
          } catch {
            /* ignore */
          }
        }
        sockets.clear();
        server.close(() => resolveClose());
      }),
  };
}

async function pollUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out polling: ${label}`);
}

type ServerProc = {
  child: ChildProcessWithoutNullStreams;
  ready: {
    event: "listening";
    port: number;
    httpUrl: string;
    wsUrl: string;
  };
  exited: () => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stop: () => Promise<void>;
};

const SERVER_ENTRY = resolve(import.meta.dir, "../../pi-harness/src/main.ts");

async function startServerProc(args: {
  root: string;
  dataDir: string;
  port: number;
  token: string;
  allowAdmin?: boolean;
}): Promise<ServerProc> {
  const child = spawn(
    process.execPath,
    [
      SERVER_ENTRY,
      "--serve",
      "--data-dir",
      args.dataDir,
      "--port",
      String(args.port),
      "--token",
      args.token,
      ...(args.allowAdmin ? ["--allow-admin"] : []),
    ],
    {
      cwd: args.root,
      env: isolatedEnv(args.root),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stderrTail = "";
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const exitWaiters = new Set<() => void>();
  child.on("exit", (code, signal) => {
    exitInfo = { code, signal };
    for (const wake of exitWaiters) wake();
    exitWaiters.clear();
  });
  const ready = await new Promise<ServerProc["ready"]>((resolveReady, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`server not ready\nstderr:\n${stderrTail}`));
    }, 25_000);
    const rl = createInterface({ input: child.stderr });
    rl.on("line", (line) => {
      stderrTail = (stderrTail + line + "\n").slice(-8000);
      if (!line.startsWith("{")) return;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.event === "listening") {
          clearTimeout(timer);
          resolveReady(parsed as unknown as ServerProc["ready"]);
        }
      } catch {
        /* ignore */
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}/${signal})\n${stderrTail}`));
    });
  });
  const exited = (): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
    if (exitInfo) return Promise.resolve(exitInfo);
    return new Promise((resolveExit) => exitWaiters.add(() => resolveExit(exitInfo!)));
  };
  return {
    child,
    ready,
    exited,
    stop: async () => {
      if (!exitInfo) child.kill("SIGTERM");
      await Promise.race([
        exited(),
        new Promise<void>((resolveStop) => {
          setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              /* ignore */
            }
            resolveStop();
          }, 5000);
        }),
      ]);
    },
  };
}

describe("KovaClient stdio transport", () => {
  test(
    "prompt 流式/审批/提问/abort/重启后历史恢复",
    async () => {
      const root = tempRoot("kova-client-stdio-");
      const workspace = ensureDir(join(root, "workspace"));
      const mock = await startMockProvider(slowAwareRouter);
      cleanups.push(() => mock.close());
      const client = new KovaClient({
        transport: new StdioTransport({
          dataDir: join(root, "data"),
          cwd: workspace,
          env: isolatedEnv(root),
        }),
      });
      await client.start();
      expect(client.protocolVersion).toBe(1);
      expect(client.server?.name).toBe("kova");
      expect(client.capabilities?.streaming).toBe(true);
      try {
        await configureMock(client, mock);
        const session = await client.createSession({ cwd: workspace });
        await client.setMode({
          threadId: session.threadId,
          sessionId: session.sessionId,
          mode: "agent",
          approvalLevel: "ask",
        });

        // 1) write 工具：审批 → 落盘 → 文本收尾
        const run1 = client.prompt({
          sessionId: session.sessionId,
          threadId: session.threadId,
          cwd: workspace,
          text: "write a demo file",
        });
        const summary1 = await drivePrompt(client, run1, session);
        expect(summary1.toolInputs.some((t) => t.name === "write")).toBe(true);
        expect(summary1.approvals).toBeGreaterThanOrEqual(1);
        expect(summary1.text).toContain("完成");
        const file = join(workspace, "kova-demo.txt");
        expect(existsSync(file)).toBe(true);
        expect(readFileSync(file, "utf8")).toContain("hello from kova demo");

        // 2) Question 工具：作答 → 文本收尾
        const run2 = client.prompt({
          sessionId: session.sessionId,
          threadId: session.threadId,
          cwd: workspace,
          text: "ask me a question first",
        });
        const summary2 = await drivePrompt(client, run2, session);
        expect(summary2.questions).toBeGreaterThanOrEqual(1);
        expect(summary2.text).toContain("完成");

        // 3) abort：慢响应中急停，流式结算
        const run3 = client.prompt({
          sessionId: session.sessionId,
          threadId: session.threadId,
          cwd: workspace,
          text: "slow request",
        });
        setTimeout(() => client.abort({ threadId: session.threadId }), 200);
        const aborted = await Promise.race([
          run3.final,
          new Promise<{ ok: boolean; errorText?: string }>((resolveTimeout) =>
            setTimeout(() => resolveTimeout({ ok: false, errorText: "timeout" }), 8000),
          ),
        ]);
        expect(aborted.errorText).not.toBe("timeout");
      } finally {
        await client.close();
      }

      // 4) 重启（新进程、同一 dataDir）后会话与历史仍在
      const client2 = new KovaClient({
        transport: new StdioTransport({
          dataDir: join(root, "data"),
          cwd: workspace,
          env: isolatedEnv(root),
        }),
      });
      await client2.start();
      try {
        const listed = await client2.listSessions();
        expect(listed.sessions.length).toBeGreaterThan(0);
        const first = listed.sessions[0]!;
        const sessionId = String(first.id ?? first.sessionId ?? "");
        expect(sessionId.length).toBeGreaterThan(0);
        const history = await client2.getHistory({ sessionId });
        expect(Array.isArray(history.messages)).toBe(true);
        expect((history.messages as unknown[]).length).toBeGreaterThan(0);
        const pending = await client2.listPending({ sessionId });
        expect(Array.isArray(pending.items)).toBe(true);
      } finally {
        await client2.close();
      }
    },
    120_000,
  );
});

describe("KovaClient ws transport + --serve", () => {
  test(
    "连接/审批链路、双客户端广播、服务重启后自动重连与历史恢复",
    async () => {
      const root = tempRoot("kova-client-ws-");
      const dataDir = join(root, "data");
      const workspace = ensureDir(join(root, "workspace"));
      const port = await freePort();
      const token = "ws-e2e-token-0123456789";
      const mock = await startMockProvider(slowAwareRouter);
      cleanups.push(() => mock.close());

      let server = await startServerProc({ root, dataDir, port, token, allowAdmin: true });
      cleanups.push(() => server.stop());

      // 健康检查 + 错误 token 被拒
      const health = await fetch(`http://127.0.0.1:${port}/healthz`).then(
        (res) => res.json() as Promise<Record<string, unknown>>,
      );
      expect(health).toMatchObject({ ok: true, name: "kova-agent-server" });
      const badClient = new KovaClient({
        transport: new WsTransport({
          url: `ws://127.0.0.1:${port}/ws`,
          token: "wrong-token",
          reconnect: false,
        }),
      });
      await expect(badClient.start()).rejects.toThrow(/invalid token/);
      await badClient.close().catch(() => undefined);

      const transport = new WsTransport({
        url: `ws://127.0.0.1:${port}/ws`,
        token,
        reconnect: true,
      });
      const statuses: Array<boolean> = [];
      transport.onStatus((s) => statuses.push(s.connected));
      const client = new KovaClient({ transport });
      await client.start();
      expect(client.protocolVersion).toBe(1);
      expect(client.server?.name).toBe("kova");
      expect(client.capabilities?.sessions).toBe(true);
      let transportConnected = true;
      client.onStatus((s) => {
        transportConnected = s.connected;
      });
      const other = new KovaClient({
        transport: new WsTransport({ url: `ws://127.0.0.1:${port}/ws`, token, reconnect: false }),
      });
      await other.start();
      const notifications: Array<Record<string, unknown>> = [];
      other.onNotification((frame) => notifications.push(frame));
      try {
        await configureMock(client, mock);
        const session = await client.createSession({ cwd: workspace });
        await client.setMode({
          threadId: session.threadId,
          sessionId: session.sessionId,
          mode: "agent",
          approvalLevel: "ask",
        });

        const run1 = client.prompt({
          sessionId: session.sessionId,
          threadId: session.threadId,
          cwd: workspace,
          text: "write over ws",
        });
        const summary = await drivePrompt(client, run1, session);
        expect(summary.toolInputs.some((t) => t.name === "write")).toBe(true);
        expect(summary.approvals).toBeGreaterThanOrEqual(1);
        expect(summary.text).toContain("完成");

        // 双客户端：第二个连接看到 sessions_changed 广播，并能读取同一会话快照
        const deadline = Date.now() + 5000;
        while (
          Date.now() < deadline &&
          !notifications.some((n) => n.type === "sessions_changed" || n.type === "session_state")
        ) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(
          notifications.some((n) => n.type === "sessions_changed" || n.type === "session_state"),
        ).toBe(true);
        const snapshot = await other.getSnapshot(session.sessionId);
        expect(snapshot.type).toBe("thread_snapshot");

        // 服务端重启：WS 自动重连后继续复用同一 client，历史仍在
        await server.stop();
        await server.exited();
        await pollUntil(() => !transportConnected, 5000, "transport disconnected");
        // 断线期间发起的请求先进入 transport 有界队列，重连后补发
        const queuedPing = client.ping(20_000);
        server = await startServerProc({
          root,
          dataDir,
          port,
          token,
          allowAdmin: true,
        });
        expect(await queuedPing).toMatchObject({ type: "pong" });
        await pollUntil(() => transportConnected, 10_000, "transport reconnected");
        const listed = await client.listSessions();
        expect(
          listed.sessions.some(
            (row) => String(row.id ?? row.sessionId ?? "") === session.sessionId,
          ),
        ).toBe(true);
        const history = await client.getHistory({ sessionId: session.sessionId });
        expect((history.messages as unknown[]).length).toBeGreaterThan(0);
        expect(statuses.includes(false)).toBe(true);
        expect(statuses.at(-1)).toBe(true);
      } finally {
        await other.close().catch(() => undefined);
        await client.close().catch(() => undefined);
        await server.stop().catch(() => undefined);
      }
    },
    120_000,
  );

  test(
    "mid-turn 断线且挂起审批：重连后 syncSession 取回 pending，应答审批可继续完成",
    async () => {
      const root = tempRoot("kova-client-disconnect-approval-");
      const dataDir = join(root, "data");
      const workspace = ensureDir(join(root, "workspace"));
      const serverPort = await freePort();
      const token = "ws-disconnect-approval-token-1";
      const mock = await startMockProvider(demoRouter);
      cleanups.push(() => mock.close());
      const server = await startServerProc({
        root,
        dataDir,
        port: serverPort,
        token,
        allowAdmin: true,
      });
      cleanups.push(() => server.stop());
      const proxy = await startTcpProxy(serverPort);
      cleanups.push(() => proxy.close());
      const client = new KovaClient({
        transport: new WsTransport({
          url: `ws://127.0.0.1:${proxy.port}/ws`,
          token,
          reconnect: true,
        }),
      });
      await client.start();
      try {
        await configureMock(client, mock);
        const session = await client.createSession({ cwd: workspace });
        await client.setMode({
          threadId: session.threadId,
          sessionId: session.sessionId,
          mode: "agent",
          approvalLevel: "ask",
        });
        const run = client.prompt({
          sessionId: session.sessionId,
          threadId: session.threadId,
          cwd: workspace,
          text: "write file with approval",
        });
        const events: PromptEvent[] = [];
        let approvalId = "";
        const collect = (async () => {
          for await (const event of run) {
            events.push(event);
            if (event.type === "approval") {
              approvalId = String(event.data.approvalId ?? "");
              // 收到审批卡后不立即应答，直接切网络：挂起交互应能在重连后恢复
              proxy.cutAll();
            }
          }
        })();
        await pollUntil(() => approvalId.length > 0, 10_000, "approval event arrived");
        await collect;
        const result = await run.final;
        expect(result.ok).toBe(false);
        await pollUntil(async () => {
          try {
            await client.ping(2000);
            return true;
          } catch {
            return false;
          }
        }, 10_000, "client reconnected after approval cut");

        const synced = await client.syncSession(session.sessionId);
        const pendingItems = Array.isArray(synced.pending.items)
          ? (synced.pending.items as Array<Record<string, unknown>>)
          : [];
        const found = pendingItems.find((item) => {
          const payload = item.payload as { approvalId?: string } | undefined;
          return item.kind === "permission" && payload?.approvalId === approvalId;
        });
        expect(found).toBeDefined();

        await client.confirmTool({
          approvalId,
          approved: true,
          threadId: session.threadId,
          sessionId: session.sessionId,
        });
        const written = join(workspace, "kova-demo.txt");
        await pollUntil(async () => {
          if (!existsSync(written)) return false;
          const after = await client.syncSession(session.sessionId);
          const items = Array.isArray(after.pending.items)
            ? (after.pending.items as unknown[])
            : [];
          return items.length === 0;
        }, 10_000, "approval answered and turn completed");
        expect(readFileSync(written, "utf8")).toContain("hello from kova demo");
      } finally {
        await client.close().catch(() => undefined);
        await proxy.close().catch(() => undefined);
        await server.stop().catch(() => undefined);
      }
    },
    120_000,
  );

  test(
    "mid-turn 断线：活动 prompt 明确结算，重连后 syncSession 对齐历史/挂起交互",
    async () => {
      const root = tempRoot("kova-client-disconnect-");
      const dataDir = join(root, "data");
      const workspace = ensureDir(join(root, "workspace"));
      const serverPort = await freePort();
      const token = "ws-disconnect-token-987654";
      const mock = await startMockProvider(slowAwareRouter);
      cleanups.push(() => mock.close());

      const server = await startServerProc({
        root,
        dataDir,
        port: serverPort,
        token,
        allowAdmin: true,
      });
      cleanups.push(() => server.stop());
      const proxy = await startTcpProxy(serverPort);
      cleanups.push(() => proxy.close());

      const client = new KovaClient({
        transport: new WsTransport({
          url: `ws://127.0.0.1:${proxy.port}/ws`,
          token,
          reconnect: true,
        }),
      });
      await client.start();
      try {
        await configureMock(client, mock);
        const session = await client.createSession({ cwd: workspace });
        await client.setMode({
          threadId: session.threadId,
          sessionId: session.sessionId,
          mode: "agent",
          approvalLevel: "auto",
        });

        const run = client.prompt({
          sessionId: session.sessionId,
          threadId: session.threadId,
          cwd: workspace,
          text: "mid-disconnect slow reply",
        });
        const events: PromptEvent[] = [];
        const collect = (async () => {
          for await (const event of run) events.push(event);
        })();
        // 等 mock provider 收到请求（说明服务端 turn 已在跑）再切断连接
        await mock.waitForRequest((body) => messageText(body).includes("mid-disconnect"));
        proxy.cutAll();
        await collect;
        const result = await run.final;
        expect(result.ok).toBe(false);
        const errorEvent = events.find((e) => e.type === "error");
        expect(errorEvent && errorEvent.type === "error" ? errorEvent.errorText : "").toContain(
          "connection lost",
        );

        // 等自动重连完成，再用 syncSession 对齐：服务端 turn 仍跑完并落盘
        await pollUntil(async () => {
          try {
            await client.ping(2000);
            return true;
          } catch {
            return false;
          }
        }, 10_000, "client reconnected after mid-turn cut");
        await pollUntil(async () => {
          const current = await client.syncSession(session.sessionId);
          const history = current.history.messages;
          return (
            Array.isArray(history) &&
            JSON.stringify(history).includes("late reply after disconnect")
          );
        }, 10_000, "history contains completed turn");
        const synced = await client.syncSession(session.sessionId);
        expect(synced.snapshot.type).toBe("thread_snapshot");
        expect(Array.isArray(synced.pending.items)).toBe(true);
      } finally {
        await client.close().catch(() => undefined);
        await proxy.close().catch(() => undefined);
        await server.stop().catch(() => undefined);
      }
    },
    120_000,
  );
});

describe("KovaClient handshake", () => {
  test("拒绝服务端协议主版本高于客户端", async () => {
    class NewerServerTransport implements ClientTransport {
      private lineHandler: ((line: string) => void) | null = null;
      onLine(handler: (line: string) => void): () => void {
        this.lineHandler = handler;
        return () => {
          this.lineHandler = null;
        };
      }
      onClose(): () => void {
        return () => undefined;
      }
      async start(): Promise<void> {}
      send(line: string): void {
        const msg = JSON.parse(line) as { id?: string; type?: string };
        if (msg.type !== "hello") return;
        queueMicrotask(() => {
          this.lineHandler?.(
            JSON.stringify({
              id: msg.id,
              type: "hello",
              protocolVersion: 99,
              serverInfo: { name: "fake", version: "9.9.9" },
              capabilities: {},
            }),
          );
        });
      }
      async close(): Promise<void> {}
    }
    const client = new KovaClient({ transport: new NewerServerTransport() });
    await expect(client.start()).rejects.toThrow(/newer than this client supports/);
  });
});

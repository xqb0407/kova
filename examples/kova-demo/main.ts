/**
 * examples/kova-demo：独立 Agent + SDK 的最终验收脚本（无 Electron）。
 *
 * 用法：
 *   bun examples/kova-demo/main.ts                      # 默认 stdio：spawn --standalone worker
 *   bun examples/kova-demo/main.ts --transport ws --url ws://127.0.0.1:8787/ws --data-dir /tmp/kova-serve --allow-admin
 *
 * 场景：mock provider 离线运行
 *   1. 建会话 → write 工具（审批卡 → tool_confirm）→ 写入文件 → 文本收尾
 *   2. Question 工具 → data-question → question_answer → 文本收尾
 *   3. 慢响应 prompt → abort → 流式结算
 *   4. 断开重连/重启后 list_sessions + get_history 仍能恢复会话
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KovaClient,
  StdioTransport,
  WsTransport,
  type PromptEvent,
  type PromptRun,
} from "../../packages/kova-client/src/index.ts";
import {
  demoRouter,
  startMockProvider,
  type MockProvider,
  type MockRouter,
} from "../mock-provider.ts";

type DemoOptions = {
  transport: "stdio" | "ws";
  dataDir: string | null;
  url: string | null;
  token: string | null;
  pairCode: string | null;
  workspace: string | null;
  keepData: boolean;
  allowAdmin: boolean;
};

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
] as const;

function parseArgs(argv: string[]): DemoOptions {
  const get = (name: string): string | null => {
    const eq = `${name}=`;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === name) {
        const next = argv[i + 1];
        return next && !next.startsWith("--") ? next : null;
      }
      if (argv[i].startsWith(eq)) return argv[i].slice(eq.length) || null;
    }
    return null;
  };
  const transportRaw = get("--transport") ?? "stdio";
  if (transportRaw !== "stdio" && transportRaw !== "ws") {
    throw new Error(`--transport must be stdio or ws (got ${transportRaw})`);
  }
  return {
    transport: transportRaw,
    dataDir: get("--data-dir"),
    url: get("--url"),
    token: get("--token"),
    pairCode: get("--pair-code"),
    workspace: get("--workspace"),
    keepData: argv.includes("--keep-data"),
    allowAdmin: argv.includes("--allow-admin"),
  };
}

function isolatedEnv(dataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLEARED_ENV) delete env[key];
  env.HOME = dataDir;
  env.USERPROFILE = dataDir;
  env.KOVA_CREDENTIALS_FILE = join(dataDir, "no-shared-credentials.json");
  env.PI_LOG_LEVEL = "error";
  return env;
}

function lastUserText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages)
    ? (body.messages as Array<{ role?: string; content?: unknown }>)
    : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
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
  }
  return "";
}

function demoRouterWithSlow(): MockRouter {
  return (body) => {
    const prompt = lastUserText(body);
    const messages = Array.isArray(body.messages)
      ? (body.messages as Array<{ role?: string }>)
      : [];
    const hasToolResult = messages.at(-1)?.role === "tool";
    if (!hasToolResult && /\b(slow|abort)\b/i.test(prompt)) {
      return { kind: "text", text: "slow reply that should be aborted", delayMs: 5000 };
    }
    return demoRouter(body);
  };
}

function log(message: string): void {
  process.stdout.write(`${message}\n`);
}

function chooseQuestionAnswers(data: Record<string, unknown>): Array<Record<string, unknown>> {
  const questions = Array.isArray(data.questions)
    ? (data.questions as Array<Record<string, unknown>>)
    : [];
  if (questions.length === 0) {
    return [{ questionId: "q-0", skipped: true }];
  }
  return questions.map((q, i) => {
    if (q.freeText === true) {
      return { questionId: `q-${i}`, selectedIds: [], otherText: "demo answer" };
    }
    const options = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : [];
    const recommended = options.findIndex((o) => o.recommended === true);
    const index = recommended >= 0 ? recommended : 0;
    return { questionId: `q-${i}`, selectedIds: options.length > 0 ? [`o-${index}`] : [] };
  });
}

async function runPrompt(
  client: KovaClient,
  run: PromptRun,
  ids: { sessionId: string; threadId: string },
  label: string,
): Promise<{ text: string; toolCalls: number; approvals: number; questions: number }> {
  let text = "";
  let toolCalls = 0;
  let approvals = 0;
  let questions = 0;
  log(`\n[${label}] prompt started (${run.requestId})`);
  for await (const event of run) {
    if (event.type === "text-delta") {
      text += event.delta;
      process.stdout.write(event.delta);
    } else if (event.type === "tool-input") {
      toolCalls += 1;
      log(`\n  [tool] ${event.toolName ?? "?"} ${JSON.stringify(event.input ?? null)}`);
    } else if (event.type === "tool-output") {
      log(`\n  [tool result] ${String(event.output ?? "").slice(0, 200)}`);
    } else if (event.type === "tool-error") {
      log(`\n  [tool error] ${event.errorText}`);
    } else if (event.type === "approval") {
      approvals += 1;
      const data = event.data;
      log(
        `\n  [approval] ${String(data.toolName ?? "tool")} ${JSON.stringify(data.input ?? null)}`,
      );
      await client.confirmTool({
        approvalId: String(data.approvalId ?? ""),
        approved: true,
        threadId: ids.threadId,
        sessionId: ids.sessionId,
      });
    } else if (event.type === "question") {
      questions += 1;
      const data = event.data;
      log(`\n  [question] ${JSON.stringify(data.questions ?? data)}`);
      await client.answerQuestion({
        questionId: String(data.questionId ?? ""),
        answers: chooseQuestionAnswers(data),
      });
    } else if (event.type === "error") {
      log(`\n  [error] ${event.errorText}`);
    } else if (event.type === "finish") {
      log("\n  [finish]");
    }
  }
  const result = await run.final;
  if (!result.ok) throw new Error(`${label} failed: ${result.errorText ?? "unknown error"}`);
  return { text, toolCalls, approvals, questions };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const tempRoot = options.dataDir
    ? null
    : mkdtempSync(join(tmpdir(), "kova-demo-"));
  const dataDir = options.dataDir ?? tempRoot!;
  const workspace = options.workspace ?? join(dataDir, "demo-workspace");
  mkdirSync(workspace, { recursive: true });

  const mock: MockProvider = await startMockProvider(demoRouterWithSlow());
  let client: KovaClient | null = null;
  let cleanupData = false;
  try {
    log(`[demo] transport=${options.transport} dataDir=${dataDir} workspace=${workspace}`);

    const makeTransport = () => {
      if (options.transport === "stdio") {
        return new StdioTransport({ dataDir, env: isolatedEnv(dataDir), cwd: workspace });
      }
      if (!options.url) {
        throw new Error("--transport ws requires --url ws://host:port/ws");
      }
      return new WsTransport({
        url: options.url,
        token: options.token ?? undefined,
        dataDir,
        pairCode: options.pairCode ?? undefined,
        reconnect: true,
      });
    };

    const connect = async (): Promise<KovaClient> => {
      const c = new KovaClient({ transport: makeTransport() });
      await c.start();
      return c;
    };

    client = await connect();
    log("[demo] connected");

    // 配置 mock provider（ws 模式服务端需要 --allow-admin）
    let provider: string;
    try {
      const added = await client.addCustomProvider({
        name: "demo-mock",
        baseUrl: mock.baseUrl,
        apiKey: "demo-key",
        api: "openai-chat",
        models: [
          {
            id: "mock-model",
            name: "Demo Mock Model",
            contextWindow: 200_000,
            maxTokens: 8192,
          },
        ],
      });
      provider = added.provider;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("仅限桌面端") || message.toLowerCase().includes("denied")) {
        throw new Error(
          `${message}\n提示：ws 服务端启动时请加 --allow-admin（或先在同一 dataDir 用 stdio 配置模型）`,
        );
      }
      throw err;
    }
    await client.setModel({ provider, modelId: "mock-model" });

    const session = await client.createSession({ cwd: workspace });
    await client.setMode({
      threadId: session.threadId,
      sessionId: session.sessionId,
      mode: "agent",
      approvalLevel: "ask",
    });
    log(`[demo] session=${session.sessionId} thread=${session.threadId}`);

    // 1) write 工具：审批卡 → 批准 → 落盘 → 文本收尾
    const run1 = client.prompt({
      sessionId: session.sessionId,
      threadId: session.threadId,
      cwd: workspace,
      text: "请写一个 demo 文件",
    });
    const r1 = await runPrompt(client, run1, session, "write");
    if (r1.toolCalls < 1) throw new Error("expected a tool call in write scenario");
    if (r1.approvals < 1) throw new Error("expected an approval request in write scenario");
    const written = join(workspace, "kova-demo.txt");
    if (!existsSync(written)) throw new Error(`expected file not found: ${written}`);
    const content = readFileSync(written, "utf8");
    if (!content.includes("hello from kova demo")) {
      throw new Error(`unexpected file content: ${content}`);
    }
    log(`[demo] write scenario ok: ${written}`);

    // 2) Question 工具：提问 → 回答 → 文本收尾
    const run2 = client.prompt({
      sessionId: session.sessionId,
      threadId: session.threadId,
      cwd: workspace,
      text: "please ask a question first",
    });
    const r2 = await runPrompt(client, run2, session, "question");
    if (r2.questions < 1) throw new Error("expected a Question interaction");
    log("[demo] question scenario ok");

    // 3) abort：慢响应中停止
    const run3 = client.prompt({
      sessionId: session.sessionId,
      threadId: session.threadId,
      cwd: workspace,
      text: "slow request to abort",
    });
    setTimeout(() => client?.abort({ threadId: session.threadId }), 250);
    const aborted = await Promise.race([
      run3.final,
      new Promise<{ ok: boolean; errorText?: string }>((resolve) =>
        setTimeout(() => resolve({ ok: false, errorText: "abort did not settle in time" }), 8000),
      ),
    ]);
    if (!aborted.ok && aborted.errorText === "abort did not settle in time") {
      throw new Error("abort scenario did not settle");
    }
    log(`[demo] abort scenario ok (ok=${aborted.ok})`);

    // 4) 断开重连后会话/历史仍在
    await client.close();
    client = await connect();
    const listed = await client.listSessions();
    if (!listed.sessions.some((s) => String(s.id ?? s.sessionId ?? "") === session.sessionId)) {
      throw new Error("session missing after reconnect");
    }
    const history = await client.getHistory({ sessionId: session.sessionId });
    const messages = Array.isArray(history.messages) ? history.messages : [];
    if (messages.length === 0) throw new Error("history is empty after reconnect");
    const pending = await client.listPending({ sessionId: session.sessionId });
    log(
      `[demo] reconnect/recovery ok: sessions=${listed.sessions.length} history=${messages.length} pending=${Array.isArray(pending.items) ? pending.items.length : 0}`,
    );

    log("\nDEMO OK");
    cleanupData = !options.keepData && tempRoot !== null;
  } finally {
    if (client) await client.close().catch(() => undefined);
    mock.close();
    if (cleanupData && tempRoot) {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    } else if (tempRoot) {
      log(`[demo] kept temp data dir: ${tempRoot}`);
    }
  }
}

main().catch((err) => {
  process.stderr.write(`[demo] FAILED: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exitCode = 1;
});

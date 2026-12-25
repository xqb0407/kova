/**
 * 交互式终端 demo（不是正式 TUI，只用来验证/演示独立 Agent 全链路）。
 *
 * 用法：
 *   bun examples/kova-demo/interactive.ts                 # stdio + 离线 mock provider
 *   bun examples/kova-demo/interactive.ts --real          # 用 data-dir 里已配置的真实模型
 *   bun examples/kova-demo/interactive.ts --ws-url ws://127.0.0.1:8787/ws --token <token>
 *
 * 命令：直接输入文本发送；/new 新会话；/history 查看历史条数；/list 会话列表；
 * /help 帮助；/quit 退出。工具审批会询问 y/N，Question 会打印选项并等待选择。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  KovaClient,
  StdioTransport,
  WsTransport,
  type JsonFrame,
} from "../../packages/kova-client/src/index.ts";
import { demoRouter, startMockProvider, type MockProvider } from "../mock-provider.ts";

type Args = {
  dataDir: string | null;
  workspace: string | null;
  wsUrl: string | null;
  token: string | null;
  real: boolean;
  keepData: boolean;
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

function isolatedEnv(dataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLEARED_ENV) delete env[key];
  env.HOME = dataDir;
  env.USERPROFILE = dataDir;
  env.KOVA_CREDENTIALS_FILE = join(dataDir, "no-shared-credentials.json");
  env.PI_LOG_LEVEL = "error";
  return env;
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | null => {
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === name && argv[i + 1] && !argv[i + 1]!.startsWith("--")) return argv[i + 1]!;
      if (argv[i]!.startsWith(`${name}=`)) return argv[i]!.slice(name.length + 1);
    }
    return null;
  };
  return {
    dataDir: get("--data-dir"),
    workspace: get("--workspace"),
    wsUrl: get("--ws-url"),
    token: get("--token"),
    real: argv.includes("--real"),
    keepData: argv.includes("--keep-data"),
  };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const tempRoot = args.dataDir ? null : mkdtempSync(join(tmpdir(), "kova-demo-interactive-"));
  const dataDir = resolve(args.dataDir ?? tempRoot!);
  const workspace = resolve(args.workspace ?? join(dataDir, "demo-workspace"));
  mkdirSync(workspace, { recursive: true });

  let mock: MockProvider | null = null;
  let client: KovaClient | null = null;
  let rl: ReturnType<typeof createInterface> | null = null;
  try {
    if (!args.real) {
      mock = await startMockProvider(demoRouter);
    }
    const transport = args.wsUrl
      ? new WsTransport({
          url: args.wsUrl,
          token: args.token ?? undefined,
          dataDir,
          reconnect: true,
        })
      : new StdioTransport({
          dataDir,
          cwd: workspace,
          env: args.real ? process.env : isolatedEnv(dataDir),
        });
    client = new KovaClient({ transport });
    await client.start();
    if (mock && client) {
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
              maxTokens: 8_192,
            },
          ],
        });
        await client.setModel({ provider: added.provider, modelId: "mock-model" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("仅限桌面端") || message.toLowerCase().includes("denied")) {
          throw new Error(
            `${message}\n提示：连接 --serve 时启动服务端请加 --allow-admin（或先在同一 dataDir 配置好模型并用 --real）`,
          );
        }
        throw err;
      }
    }

    const createSession = async () => {
      const session = await client!.createSession({ cwd: workspace });
      await client!.setMode({
        threadId: session.threadId,
        sessionId: session.sessionId,
        mode: "agent",
        approvalLevel: "ask",
      });
      return session;
    };
    let session = await createSession();

    const queued: string[] = [];
    const waiters: Array<(line: string) => void> = [];
    rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.on("line", (line) => {
      const waiter = waiters.shift();
      if (waiter) waiter(line);
      else queued.push(line);
    });
    const ask = (prompt: string): Promise<string> => {
      process.stdout.write(prompt);
      const ready = queued.shift();
      if (ready !== undefined) return Promise.resolve(ready);
      return new Promise<string>((resolveLine) => waiters.push(resolveLine));
    };

    console.log(
      [
        "Kova 交互式 demo",
        `  session: ${session.sessionId}`,
        `  workspace: ${workspace}`,
        `  provider: ${args.real ? "现有配置" : "离线 mock"}`,
        "  输入文本发送；/new 新会话；/history 历史；/list 列表；/help 帮助；/quit 退出",
      ].join("\n"),
    );

    const answerQuestions = async (data: JsonFrame): Promise<JsonFrame[]> => {
      const questions = Array.isArray(data.questions) ? (data.questions as JsonFrame[]) : [];
      const answers: JsonFrame[] = [];
      for (let i = 0; i < questions.length; i++) {
        const q = questions[i]!;
        const options = Array.isArray(q.options) ? (q.options as JsonFrame[]) : [];
        console.log(`\n[提问] ${String(q.title ?? "")}`);
        options.forEach((opt, j) => {
          console.log(`  ${j + 1}. ${String(opt.title ?? "")}${opt.recommended ? "（推荐）" : ""}`);
        });
        if (q.freeText === true) console.log("  （直接输入回答文本）");
        const raw = (await ask("回答> ")).trim();
        if (q.freeText === true) {
          answers.push({ questionId: `q-${i}`, selectedIds: [], ...(raw ? { otherText: raw } : { skipped: true }) });
          continue;
        }
        const recommendedIndex = options.findIndex((opt) => opt.recommended === true);
        let chosenIndex = recommendedIndex >= 0 ? recommendedIndex : 0;
        let otherText: string | undefined;
        if (/^\d+$/.test(raw)) {
          const index = Number(raw) - 1;
          if (index >= 0 && index < options.length) chosenIndex = index;
        } else if (raw.length > 0) {
          otherText = raw;
        }
        answers.push({
          questionId: `q-${i}`,
          selectedIds: options.length > 0 && chosenIndex >= 0 ? [`o-${chosenIndex}`] : [],
          ...(otherText ? { otherText } : {}),
        });
      }
      return answers;
    };

    while (true) {
      const line = (await ask("\n你> ")).trim();
      if (!line) continue;
      if (line === "/quit" || line === "/exit") break;
      if (line === "/help") {
        console.log("/new 新会话；/history 历史条数；/list 会话列表；/quit 退出");
        continue;
      }
      if (line === "/new") {
        session = await createSession();
        console.log(`新会话：${session.sessionId}`);
        continue;
      }
      if (line === "/history") {
        const history = await client.getHistory({ sessionId: session.sessionId });
        const messages = Array.isArray(history.messages) ? history.messages.length : 0;
        console.log(`当前会话 ${session.sessionId} 历史消息数：${messages}`);
        continue;
      }
      if (line === "/list") {
        const listed = await client.listSessions();
        for (const row of listed.sessions.slice(0, 10)) {
          const id = String(row.sessionId ?? row.id ?? "");
          const title = String((row as JsonFrame).title ?? row.firstMessage ?? "").slice(0, 60);
          console.log(`  ${id}  ${title}`);
        }
        continue;
      }

      const run = client.prompt({
        sessionId: session.sessionId,
        threadId: session.threadId,
        cwd: workspace,
        text: line,
      });
      let wroteText = false;
      for await (const event of run) {
        if (event.type === "text-delta") {
          wroteText = true;
          process.stdout.write(event.delta);
        } else if (event.type === "tool-input") {
          console.log(`\n[工具] ${event.toolName ?? "?"} ${JSON.stringify(event.input ?? null)}`);
        } else if (event.type === "tool-output") {
          console.log(`\n[结果] ${String(event.output ?? "").slice(0, 240)}`);
        } else if (event.type === "tool-error") {
          console.log(`\n[工具失败] ${event.errorText.slice(0, 240)}`);
        } else if (event.type === "approval") {
          const approvalId = String(event.data.approvalId ?? "");
          const toolName = String(event.data.toolName ?? "tool");
          const answer = (await ask(`\n[审批] 允许执行 ${toolName}? [y/N] `)).trim().toLowerCase();
          const approved = answer === "y" || answer === "yes";
          await client.confirmTool({
            approvalId,
            approved,
            threadId: session.threadId,
            sessionId: session.sessionId,
            ...(approved ? {} : { reason: "user denied in interactive demo" }),
          });
          console.log(approved ? "[已允许]" : "[已拒绝]");
        } else if (event.type === "question") {
          const questionId = String(event.data.questionId ?? "");
          const answers = await answerQuestions(event.data);
          await client.answerQuestion({ questionId, answers });
          console.log("[已作答]");
        } else if (event.type === "error") {
          console.log(`\n[错误] ${event.errorText}`);
        } else if (event.type === "finish") {
          if (wroteText) process.stdout.write("\n");
        }
      }
      const final = await run.final;
      if (!final.ok) {
        console.log(`\n[本轮失败] ${final.errorText ?? "unknown"}`);
      } else if (!wroteText) {
        console.log("\n[本轮结束]");
      }
    }
    return 0;
  } finally {
    rl?.close();
    if (client) await client.close().catch(() => undefined);
    mock?.close();
    if (tempRoot && !args.keepData) {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    } else if (tempRoot) {
      console.log(`保留临时数据目录：${tempRoot}`);
    }
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[interactive-demo] ${message}\n`);
    process.exitCode = 1;
  });

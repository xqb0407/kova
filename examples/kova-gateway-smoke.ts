/**
 * 真实网关冒烟：连接已启动的 `kova serve`（WebSocket），新建会话、发一轮 prompt，
 * 自动处理审批/提问，最后打印会话与历史统计。
 *
 * 用法：
 *   bun examples/kova-gateway-smoke.ts --data-dir /tmp/kova-data --model provider/model -p "..."
 *   bun examples/kova-gateway-smoke.ts --url ws://127.0.0.1:8787/ws --token <token>
 *
 * 先启动服务：
 *   kova serve --host 127.0.0.1 --port 8787 --data-dir /tmp/kova-data
 *
 * 说明：脚本只做冒烟，不代替正式 e2e；token 优先取参数，其次读
 * `<data-dir>/server/token`，不会打印 token 本身。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { KovaClient, WsTransport, type PromptEvent } from "../packages/kova-client/src/index.ts";

type SmokeOptions = {
  url: string | null;
  token: string | null;
  dataDir: string | null;
  cwd: string | null;
  model: { provider: string; modelId: string } | null;
  approvalLevel: string;
  prompt: string;
};

const DEFAULT_PROMPT =
  "Use the bash tool to run this exact command: printf KOVA_REAL_TOOL_OK . Then reply with the exact tool output.";

function readValue(args: string[], index: number, name: string): { value: string; next: number } {
  const arg = args[index]!;
  const eq = `${name}=`;
  if (arg.startsWith(eq)) return { value: arg.slice(eq.length), next: index + 1 };
  const next = args[index + 1];
  if (next === undefined) throw new Error(`${name} requires a value`);
  return { value: next, next: index + 2 };
}

function parseModel(raw: string): { provider: string; modelId: string } {
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) {
    throw new Error(`--model must be <provider>/<modelId> (received: ${raw})`);
  }
  return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
}

function parseArgs(argv: string[]): SmokeOptions {
  const options: SmokeOptions = {
    url: null,
    token: null,
    dataDir: null,
    cwd: null,
    model: null,
    approvalLevel: "ask",
    prompt: DEFAULT_PROMPT,
  };
  for (let i = 0; i < argv.length; ) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: bun examples/kova-gateway-smoke.ts [--url ws://host:port/ws] [--token <token>] " +
          "[--data-dir <dir>] [--cwd <dir>] [--model provider/model] [--approval-level ask] [-p <text>]\n",
      );
      process.exit(0);
    }
    if (arg === "--url" || arg.startsWith("--url=")) {
      const { value, next } = readValue(argv, i, "--url");
      options.url = value;
      i = next;
      continue;
    }
    if (arg === "--token" || arg.startsWith("--token=")) {
      const { value, next } = readValue(argv, i, "--token");
      options.token = value;
      i = next;
      continue;
    }
    if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
      const { value, next } = readValue(argv, i, "--data-dir");
      options.dataDir = resolve(value);
      i = next;
      continue;
    }
    if (arg === "--cwd" || arg.startsWith("--cwd=")) {
      const { value, next } = readValue(argv, i, "--cwd");
      options.cwd = resolve(value);
      i = next;
      continue;
    }
    if (arg === "--model" || arg.startsWith("--model=")) {
      const { value, next } = readValue(argv, i, "--model");
      options.model = parseModel(value);
      i = next;
      continue;
    }
    if (arg === "--approval-level" || arg.startsWith("--approval-level=")) {
      const { value, next } = readValue(argv, i, "--approval-level");
      options.approvalLevel = value;
      i = next;
      continue;
    }
    if (arg === "-p" || arg === "--prompt" || arg.startsWith("--prompt=")) {
      const { value, next } = readValue(argv, i, arg === "-p" ? "-p" : "--prompt");
      options.prompt = value;
      i = next;
      continue;
    }
    throw new Error(`unknown option: ${arg}`);
  }
  return options;
}

function resolveToken(options: SmokeOptions): string {
  if (options.token) return options.token;
  if (options.dataDir) {
    const file = join(options.dataDir, "server", "token");
    if (existsSync(file)) {
      const value = readFileSync(file, "utf8").trim();
      if (value) return value;
    }
  }
  throw new Error("no token: pass --token or --data-dir with server/token");
}

function chooseAnswers(data: Record<string, unknown>): Array<Record<string, unknown>> {
  const questions = Array.isArray(data.questions)
    ? (data.questions as Array<Record<string, unknown>>)
    : [];
  if (questions.length === 0) return [{ questionId: "q-0", skipped: true }];
  return questions.map((question, index) => {
    if (question.freeText === true) {
      return { questionId: `q-${index}`, selectedIds: [], otherText: "gateway smoke test" };
    }
    const options = Array.isArray(question.options)
      ? (question.options as Array<Record<string, unknown>>)
      : [];
    const recommended = options.findIndex((option) => option.recommended === true);
    const chosen = recommended >= 0 ? recommended : 0;
    return {
      questionId: `q-${index}`,
      selectedIds: options.length > 0 ? [`o-${chosen}`] : [],
      ...(options.length === 0 ? { skipped: true } : {}),
    };
  });
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const url = options.url ?? "ws://127.0.0.1:8787/ws";
  const token = resolveToken(options);
  const cwd = options.cwd ?? process.cwd();
  const client = new KovaClient({
    transport: new WsTransport({ url, token, reconnect: false }),
    defaultTimeoutMs: 120_000,
  });
  const stats = { approvals: 0, questions: 0, tools: 0, text: "" };
  try {
    await client.start();
    const session = await client.createSession({
      cwd,
      ...(options.model ? { model: options.model } : {}),
    });
    await client.setMode({
      threadId: session.threadId,
      sessionId: session.sessionId,
      mode: "agent",
      approvalLevel: options.approvalLevel,
    });
    process.stderr.write(`[gateway-smoke] session=${session.sessionId}\n`);
    const run = client.prompt({
      sessionId: session.sessionId,
      threadId: session.threadId,
      cwd,
      text: options.prompt,
    });
    for await (const event of run) {
      await handleEvent(event, client, session, stats);
    }
    const final = await run.final;
    const listed = await client.listSessions();
    const history = await client.getHistory({ sessionId: session.sessionId, tail: 50 });
    process.stdout.write(
      `${JSON.stringify({
        ok: final.ok,
        ...(final.errorText ? { error: final.errorText } : {}),
        sessionId: session.sessionId,
        approvals: stats.approvals,
        questions: stats.questions,
        tools: stats.tools,
        text: stats.text,
        sessions: listed.sessions.length,
        historyMessages: Array.isArray(history.messages) ? history.messages.length : 0,
      })}\n`,
    );
    if (!final.ok) process.exitCode = 1;
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function handleEvent(
  event: PromptEvent,
  client: KovaClient,
  session: { sessionId: string; threadId: string },
  stats: { approvals: number; questions: number; tools: number; text: string },
): Promise<void> {
  switch (event.type) {
    case "text-delta":
      stats.text += event.delta;
      process.stdout.write(event.delta);
      break;
    case "tool-input":
      stats.tools += 1;
      process.stderr.write(`[gateway-smoke] tool ${event.toolName ?? "tool"}\n`);
      break;
    case "approval":
      stats.approvals += 1;
      await client.confirmTool({
        approvalId: String(event.data.approvalId ?? ""),
        approved: true,
        threadId: session.threadId,
        sessionId: session.sessionId,
      });
      process.stderr.write("[gateway-smoke] approval approved\n");
      break;
    case "question":
      stats.questions += 1;
      await client.answerQuestion({
        questionId: String(event.data.questionId ?? ""),
        answers: chooseAnswers(event.data),
      });
      process.stderr.write("[gateway-smoke] question answered\n");
      break;
    case "tool-error":
      process.stderr.write(`[gateway-smoke] tool error: ${event.errorText}\n`);
      break;
    case "error":
      process.stderr.write(`[gateway-smoke] error: ${event.errorText}\n`);
      break;
    default:
      break;
  }
}

main().catch((error) => {
  process.stderr.write(`gateway-smoke: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});

/**
 * `kova -p "..."`：一次性无头执行，输出 text / json / stream-json。
 *
 * 通过 kova-client（stdio transport）驱动同一份 standalone runtime：
 * 与 SDK/服务端共用一套 NDJSON 协议与审批/提问语义。
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  KovaClient,
  StdioTransport,
  type PromptEvent,
  type PromptRun,
} from "kova-client";
import { resolveWorkerCommand } from "./worker";

export const APPROVAL_LEVELS = ["ask", "workspace-write", "auto-edit", "auto", "review"] as const;
export type CliApprovalLevel = (typeof APPROVAL_LEVELS)[number];
export type OutputFormat = "text" | "json" | "stream-json";

export type HeadlessOptions = {
  prompt: string;
  outputFormat: OutputFormat;
  dataDir?: string;
  cwd: string;
  model?: { provider: string; modelId: string };
  approvalLevel: CliApprovalLevel;
  /** 是否显式传了 --approval-level（resume 时未显式传则保留会话已有档位） */
  approvalLevelExplicit: boolean;
  alwaysApprove: boolean;
  /** 在已有会话继续（sessionId） */
  resume?: string;
  /** 继续最近更新的会话 */
  continueLatest: boolean;
};

export type ParsedHeadless =
  | { kind: "help" }
  | { kind: "options"; options: HeadlessOptions };

const OUTPUT_FORMATS: readonly OutputFormat[] = ["text", "json", "stream-json"];

function readOptionValue(args: string[], index: number, name: string): { value: string; next: number } {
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

export function parseHeadlessArgs(args: string[]): ParsedHeadless {
  let prompt: string | undefined;
  let outputFormat: OutputFormat = "text";
  let dataDir: string | undefined;
  let cwd = process.cwd();
  let model: { provider: string; modelId: string } | undefined;
  // 默认按工作区写入档（工作区内 write/edit 可执行；bash/越界写需审批，headless
  // 默认拒绝，需显式 --always-approve 或 --approval-level auto）。避免无头模式
  // 默认静默执行任意 shell。
  let approvalLevel: CliApprovalLevel = "workspace-write";
  let approvalLevelExplicit = false;
  let alwaysApprove = false;
  let resume: string | undefined;
  let continueLatest = false;

  for (let i = 0; i < args.length; ) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") return { kind: "help" };
    if (arg === "-p" || arg === "--prompt") {
      const next = args[i + 1];
      if (next === undefined) throw new Error(`${arg} requires a prompt value`);
      prompt = next;
      i += 2;
      continue;
    }
    if (arg.startsWith("--prompt=")) {
      prompt = arg.slice("--prompt=".length);
      i += 1;
      continue;
    }
    if (arg === "--output-format" || arg.startsWith("--output-format=")) {
      const { value, next } = readOptionValue(args, i, "--output-format");
      if (!(OUTPUT_FORMATS as readonly string[]).includes(value)) {
        throw new Error(`--output-format must be one of ${OUTPUT_FORMATS.join(", ")} (received: ${value})`);
      }
      outputFormat = value as OutputFormat;
      i = next;
      continue;
    }
    if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
      const { value, next } = readOptionValue(args, i, "--data-dir");
      dataDir = value;
      i = next;
      continue;
    }
    if (arg === "--cwd" || arg.startsWith("--cwd=")) {
      const { value, next } = readOptionValue(args, i, "--cwd");
      cwd = value;
      i = next;
      continue;
    }
    if (arg === "--model" || arg.startsWith("--model=")) {
      const { value, next } = readOptionValue(args, i, "--model");
      model = parseModel(value);
      i = next;
      continue;
    }
    if (arg === "--approval-level" || arg.startsWith("--approval-level=")) {
      const { value, next } = readOptionValue(args, i, "--approval-level");
      if (!(APPROVAL_LEVELS as readonly string[]).includes(value)) {
        throw new Error(
          `--approval-level must be one of ${APPROVAL_LEVELS.join(", ")} (received: ${value})`,
        );
      }
      approvalLevel = value as CliApprovalLevel;
      approvalLevelExplicit = true;
      i = next;
      continue;
    }
    if (arg === "--always-approve") {
      alwaysApprove = true;
      i += 1;
      continue;
    }
    if (arg === "--resume" || arg.startsWith("--resume=")) {
      const { value, next } = readOptionValue(args, i, "--resume");
      if (!value.trim()) throw new Error("--resume requires a non-empty session id");
      resume = value.trim();
      i = next;
      continue;
    }
    if (arg === "--continue") {
      continueLatest = true;
      i += 1;
      continue;
    }
    throw new Error(`unknown option for headless mode: ${arg}`);
  }

  if (prompt === undefined || prompt.length === 0) {
    throw new Error("headless mode requires -p/--prompt \"<text>\"");
  }
  if (resume && continueLatest) {
    throw new Error("--resume and --continue cannot be used together");
  }
  const workspace = resolve(cwd);
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
    throw new Error(`--cwd is not a directory: ${workspace}`);
  }
  return {
    kind: "options",
    options: {
      prompt,
      outputFormat,
      dataDir: dataDir ? resolve(dataDir) : undefined,
      cwd: workspace,
      model,
      approvalLevel,
      approvalLevelExplicit,
      alwaysApprove,
      ...(resume ? { resume } : {}),
      continueLatest,
    },
  };
}

function autoQuestionAnswers(data: Record<string, unknown>): Array<Record<string, unknown>> {
  const questions = Array.isArray(data.questions)
    ? (data.questions as Array<Record<string, unknown>>)
    : [];
  if (questions.length === 0) return [{ questionId: "q-0", skipped: true }];
  return questions.map((q, index) => {
    if (q.freeText === true) {
      return { questionId: `q-${index}`, selectedIds: [], otherText: "auto-approved in headless mode" };
    }
    const options = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : [];
    const recommended = options
      .map((opt, index) => (opt.recommended === true ? index : -1))
      .filter((index) => index >= 0);
    const chosen = recommended.length > 0 ? recommended : options.length > 0 ? [0] : [];
    const selectedIds = (q.multiSelect === true ? chosen : chosen.slice(0, 1)).map(
      (i) => `o-${i}`,
    );
    return {
      questionId: `q-${index}`,
      selectedIds,
      ...(selectedIds.length === 0 ? { skipped: true } : {}),
    };
  });
}

function emitJsonLine(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function emitResult(
  outputFormat: OutputFormat,
  result: { ok: boolean; response: string; sessionId: string; threadId: string; error?: string },
): void {
  if (outputFormat === "json") {
    emitJsonLine({
      ok: result.ok,
      response: result.response,
      sessionId: result.sessionId,
      threadId: result.threadId,
      ...(result.error ? { error: result.error } : {}),
    });
  } else if (outputFormat === "stream-json") {
    emitJsonLine({
      type: "result",
      ok: result.ok,
      response: result.response,
      sessionId: result.sessionId,
      threadId: result.threadId,
      ...(result.error ? { error: result.error } : {}),
    });
  }
}

export async function runHeadless(options: HeadlessOptions): Promise<number> {
  const worker = resolveWorkerCommand();
  const transport = new StdioTransport({
    command: worker.command,
    args: worker.argsPrefix,
    dataDir: options.dataDir,
    cwd: options.cwd,
    env: process.env,
    onStderr:
      process.env.KOVA_CLI_DEBUG === "1"
        ? (chunk) => process.stderr.write(chunk)
        : undefined,
  });
  const client = new KovaClient({ transport });
  const signalHandler = (): void => {
    void client
      .close()
      .catch(() => undefined)
      .finally(() => process.exit(130));
  };
  process.once("SIGINT", signalHandler);
  process.once("SIGTERM", signalHandler);
  let emittedText = "";
  let errorText: string | null = null;
  let sessionInfo: { sessionId: string; threadId: string } | null = null;
  try {
    await client.start();

    let resumeSessionId = options.resume;
    if (!resumeSessionId && options.continueLatest) {
      const listed = await client.listSessions();
      const candidates = listed.sessions.filter((row) => {
        const kind = typeof row.kind === "string" ? row.kind : "";
        const archived = row.archived === 1 || row.archived === true;
        return kind !== "side_chat" && !archived;
      });
      const latest = candidates[0];
      const id =
        latest && typeof latest.sessionId === "string"
          ? latest.sessionId
          : latest && typeof latest.id === "string"
            ? latest.id
            : "";
      if (!id) throw new Error("--continue: no existing session to continue");
      resumeSessionId = id;
    }

    let session: { sessionId: string; threadId: string; cwd: string };
    let resumed = false;
    if (resumeSessionId) {
      const snapshot = await client.getSnapshot(resumeSessionId);
      const meta = (snapshot.snapshot as { metadata?: Record<string, unknown> } | undefined)
        ?.metadata;
      const persistedCwd =
        meta && typeof meta.workspacePath === "string" && meta.workspacePath.length > 0
          ? meta.workspacePath
          : options.cwd;
      session = {
        sessionId: resumeSessionId,
        // 冷恢复按 sessionId 作为线程键：resolveSession(threadId, sessionId) 从索引
        // 载入已存在会话；headless 每次都是新 worker 进程，无驻留线程键冲突。
        threadId: resumeSessionId,
        cwd: persistedCwd,
      };
      resumed = true;
      if (options.model) {
        await client.setModel({ ...options.model, sessionId: resumeSessionId });
      }
    } else {
      const created = await client.createSession({
        cwd: options.cwd,
        ...(options.model ? { model: options.model } : {}),
      });
      session = {
        sessionId: created.sessionId,
        threadId: created.threadId,
        cwd: created.cwd ?? options.cwd,
      };
    }
    sessionInfo = { sessionId: session.sessionId, threadId: session.threadId };
    await client.setMode({
      threadId: session.threadId,
      sessionId: session.sessionId,
      mode: "agent",
      // resume 且用户未显式指定 --approval-level：保留会话已有审批档位，避免
      // 无头续聊悄悄把用户之前选择的权限档改成默认 workspace-write。
      ...(resumed && !options.approvalLevelExplicit
        ? {}
        : { approvalLevel: options.approvalLevel }),
    });
    if (options.outputFormat === "stream-json") {
      emitJsonLine({
        type: "init",
        sessionId: session.sessionId,
        threadId: session.threadId,
        cwd: session.cwd,
        ...(resumed ? { resumed: true } : {}),
      });
    }

    const run: PromptRun = client.prompt({
      sessionId: session.sessionId,
      threadId: session.threadId,
      cwd: session.cwd,
      text: options.prompt,
    });
    for await (const event of run) {
      await handleEvent(event);
    }

    async function handleEvent(event: PromptEvent): Promise<void> {
      switch (event.type) {
        case "text-delta":
          emittedText += event.delta;
          if (options.outputFormat === "text") {
            process.stdout.write(event.delta);
          } else if (options.outputFormat === "stream-json") {
            emitJsonLine({ type: "message", role: "assistant", delta: event.delta });
          }
          break;
        case "reasoning-delta":
          if (options.outputFormat === "stream-json") {
            emitJsonLine({ type: "thinking", delta: event.delta });
          }
          break;
        case "tool-input":
          if (options.outputFormat === "stream-json") {
            emitJsonLine({
              type: "tool_use",
              toolCallId: event.toolCallId,
              name: event.toolName,
              input: event.input,
            });
          }
          break;
        case "tool-output":
          if (options.outputFormat === "stream-json") {
            emitJsonLine({
              type: "tool_result",
              toolCallId: event.toolCallId,
              output: event.output,
              isError: false,
            });
          }
          break;
        case "tool-error":
          if (options.outputFormat === "stream-json") {
            emitJsonLine({
              type: "tool_result",
              toolCallId: event.toolCallId,
              errorText: event.errorText,
              isError: true,
            });
          }
          break;
        case "approval": {
          const approvalId = String(event.data.approvalId ?? "");
          const toolName = String(event.data.toolName ?? "");
          if (sessionInfo && approvalId) {
            await client.confirmTool({
              approvalId,
              approved: options.alwaysApprove,
              threadId: sessionInfo.threadId,
              sessionId: sessionInfo.sessionId,
              ...(options.alwaysApprove
                ? {}
                : { reason: "headless mode denies approvals unless --always-approve is set" }),
            });
          }
          if (options.outputFormat === "stream-json") {
            emitJsonLine({
              type: "approval",
              approvalId,
              toolName,
              approved: options.alwaysApprove,
            });
          }
          break;
        }
        case "question": {
          const questionId = String(event.data.questionId ?? "");
          if (questionId) {
            if (options.alwaysApprove) {
              await client.answerQuestion({
                questionId,
                answers: autoQuestionAnswers(event.data),
              });
            } else {
              await client.answerQuestion({ questionId, cancelled: true });
            }
          }
          break;
        }
        case "error":
          errorText = event.errorText;
          if (options.outputFormat === "stream-json") {
            emitJsonLine({ type: "error", errorText: event.errorText });
          }
          break;
        default:
          break;
      }
    }

    const final = await run.final;
    const ok = final.ok && !errorText;
    const failure = ok ? undefined : (final.errorText ?? errorText ?? "prompt failed");
    if (!sessionInfo) throw new Error("session was not created");
    if (options.outputFormat === "text") {
      if (emittedText.length > 0 && !emittedText.endsWith("\n")) process.stdout.write("\n");
      if (!ok) process.stderr.write(`kova: ${failure}\n`);
    }
    emitResult(options.outputFormat, {
      ok,
      response: emittedText,
      sessionId: sessionInfo.sessionId,
      threadId: sessionInfo.threadId,
      ...(failure ? { error: failure } : {}),
    });
    return ok ? 0 : 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (options.outputFormat === "stream-json") {
      emitJsonLine({ type: "error", errorText: message });
      emitResult(options.outputFormat, {
        ok: false,
        response: emittedText,
        sessionId: sessionInfo?.sessionId ?? "",
        threadId: sessionInfo?.threadId ?? "",
        error: message,
      });
    } else if (options.outputFormat === "json") {
      emitResult(options.outputFormat, {
        ok: false,
        response: emittedText,
        sessionId: sessionInfo?.sessionId ?? "",
        threadId: sessionInfo?.threadId ?? "",
        error: message,
      });
    } else {
      process.stderr.write(`kova: ${message}\n`);
    }
    return 1;
  } finally {
    process.off("SIGINT", signalHandler);
    process.off("SIGTERM", signalHandler);
    await client.close().catch(() => undefined);
  }
}

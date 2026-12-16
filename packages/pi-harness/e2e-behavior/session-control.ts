/**
 * 跨会话调度的脚本化模型 E2E（独立进程，不进 bun test 套件）。
 *
 * 模型层用 mock.module 替换模型目录，按真实上下文动态产出 tool call：
 *   父第一轮 → session_create
 *   父第二轮 → session_wait（参数从上一轮 tool result 读取）
 *   子会话   → 直接文本 "42"
 *   父第三轮 → 汇报完成
 * 驱动的是真实 agent 循环、真实工具执行、真实 resolveSession/dispatchPrompt。
 *
 * 运行：bun run e2e-behavior/session-control.ts
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
// 卡死看门狗：脚本消费错位时强制退出并保留现场
setTimeout(() => {
  console.error("WATCHDOG TIMEOUT: session-control harness hung");
  process.exit(2);
}, 45_000).unref?.();
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "bun:test";
import type { Api, AssistantMessage, Model, ToolCall } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai";

/* ---------------------------- 脚本化模型层 ---------------------------- */

const model = {
  id: "scripted",
  name: "scripted",
  api: "openai-completions",
  provider: "e2e",
  baseUrl: "",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
} as unknown as Model<Api>;

const CHILD_MARKER = "SESSION_CONTROL_CHILD";

type ScriptedTurn = {
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  text?: string;
};

function usage() {
  return {
    input: 10,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 30,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function partialOf(): AssistantMessage {
  return {
    role: "assistant",
    stopReason: "pending",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: usage(),
    timestamp: Date.now(),
  } as unknown as AssistantMessage;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part as { type?: string; text?: unknown }))
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

function lastUserText(messages: readonly Record<string, unknown>[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") return contentText(message.content);
  }
  return "";
}

function toolResultTexts(
  messages: readonly Record<string, unknown>[],
): Array<{ toolName: string; text: string }> {
  return messages
    .filter((message) => message.role === "toolResult")
    .map((message) => ({
      toolName: typeof message.toolName === "string" ? message.toolName : "",
      text: contentText(message.content),
    }));
}

function turnFor(messages: readonly Record<string, unknown>[]): ScriptedTurn {
  const user = lastUserText(messages);
  // 自动回投的内部报告（subagent-report 哨兵）→ 父会话新开一轮读到子会话结果
  if (user.includes("[[subagent-report]]")) return { text: "child reported 42" };
  // 子会话：看到自己那句 brief，直接给确定性结果，不再调用工具。
  if (user.includes(CHILD_MARKER)) return { text: "42" };
  const results = toolResultTexts(messages);
  if (!results.some((item) => item.toolName === "session_create")) {
    return {
      toolCalls: [
        {
          id: "sc-create",
          name: "session_create",
          arguments: {
            prompt: `${CHILD_MARKER}: compute 6*7 and answer with only the number`,
          },
        },
      ],
    };
  }
  // 分离场景：父会话不 wait，回合直接结束；结果由回投通道送回。
  if (user.includes("E2E_DETACHED_START")) return { text: "launched detached" };
  if (!results.some((item) => item.toolName === "session_wait")) {
    const created = results.find((item) => item.toolName === "session_create");
    const parsed = JSON.parse(created?.text ?? "{}") as {
      sessionId?: string;
      requestId?: string;
    };
    if (!parsed.sessionId || !parsed.requestId) {
      throw new Error(`session_create result missing ids: ${created?.text}`);
    }
    return {
      toolCalls: [
        {
          id: "sc-wait",
          name: "session_wait",
          arguments: {
            operations: [{ sessionId: parsed.sessionId, requestId: parsed.requestId }],
            mode: "all",
            timeoutMs: 5_000,
          },
        },
      ],
    };
  }
  return { text: "parent done" };
}

function scriptedStream(turn: ScriptedTurn): AssistantMessageEventStream {
  console.error(
    `[e2e-session] turn tools=${turn.toolCalls?.map((call) => call.name).join(",") ?? "-"} text=${turn.text ?? "-"}`,
  );
  const stream = new AssistantMessageEventStream();
  const partial = partialOf();
  const content: AssistantMessage["content"] = [];
  let index = 0;
  const push = stream.push.bind(stream);
  queueMicrotask(() => {
    try {
      push({ type: "start", partial });
      if (turn.text) {
        const textBlock = { type: "text" as const, text: turn.text };
        partial.content = [...partial.content, textBlock];
        push({ type: "text_start", contentIndex: index, partial });
        push({ type: "text_delta", contentIndex: index, delta: turn.text, partial });
        push({ type: "text_end", contentIndex: index, content: turn.text, partial });
        content.push(textBlock);
        index += 1;
      }
      for (const call of turn.toolCalls ?? []) {
        const toolCall: ToolCall = {
          type: "toolCall",
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        };
        partial.content = [...partial.content, toolCall];
        push({ type: "toolcall_start", contentIndex: index, partial });
        push({
          type: "toolcall_delta",
          contentIndex: index,
          delta: JSON.stringify(call.arguments),
          partial,
        });
        push({ type: "toolcall_end", contentIndex: index, toolCall, partial });
        content.push(toolCall);
        index += 1;
      }
      push({
        type: "done",
        reason: turn.toolCalls?.length ? "toolUse" : "stop",
        message: {
          ...partial,
          content,
          stopReason: turn.toolCalls?.length ? "toolUse" : "stop",
          usage: usage(),
        } as unknown as AssistantMessage,
      } as never);
    } catch (error) {
      push({
        type: "error",
        reason: "error",
        error: { ...partialOf(), stopReason: "error", errorMessage: String(error) },
      } as never);
    }
  });
  return stream;
}

const fakeCatalog = {
  getAvailable: async () => [model],
  getModel: () => model,
  getModels: () => [model],
  streamSimple: (_m: unknown, ctx?: { messages?: Record<string, unknown>[] }) => {
    const messages = ctx?.messages ?? [];
    // 标题生成是 1 条消息的旁路请求：不消费调度脚本。
    if (messages.length <= 1) {
      return scriptedStream({ text: "(title)" });
    }
    try {
      return scriptedStream(turnFor(messages));
    } catch (error) {
      return scriptedStream({ text: `SCRIPT ERROR: ${String(error)}` });
    }
  },
  completeSimple: async () => {
    return {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "SUMMARY" }],
      usage: usage(),
      timestamp: Date.now(),
    } as unknown as AssistantMessage;
  },
};

const fakeCatalogProxy = new Proxy(fakeCatalog, {
  get(target, prop) {
    if (prop in target) return target[prop as keyof typeof target];
    return () => undefined;
  },
});

import * as catalogOriginal from "../src/model/catalog";
import * as catalogShimOriginal from "../src/model/model-catalog";

const overrideNamespace = (target: Record<string, unknown>) => ({
  ...target,
  getModels: () => fakeCatalogProxy,
  defaultModel: async () => model,
});

mock.module("../src/model/catalog", () => overrideNamespace(catalogOriginal as never));
mock.module("../src/model/model-catalog", () => overrideNamespace(catalogShimOriginal as never));

/* ---------------------------- 真实运行时装配 ---------------------------- */

const { initStorage } = await import("../src/storage/storage");
const { dispatchPrompt } = await import("../src/protocol/protocol");
const { findRunBySession, resolveSession } = await import("../src/sessions/sessions");
const { sessionList } = await import("../src/storage/hostdb");
const { readTranscript } = await import("../src/sessions/transcript");
const {
  archiveSession,
  forkSession,
  readSession,
  renameSession,
} = await import("../src/sessions/session-control");
const { initCapabilities } = await import("../src/agent/assembly");
const { installLocalHost } = await import("../src/local-host");
const { clearTodoState } = await import("../src/todo/todo-store");

const tmp = mkdtempSync(join(tmpdir(), "kova-e2e-session-control-"));
const ws = join(tmp, "ws");
mkdirSync(ws, { recursive: true });
initStorage(join(tmp, "state.db"), join(tmp, "sessions"));
installLocalHost();
await initCapabilities();

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) {
    failures += 1;
    if (detail !== undefined) console.log(`  detail: ${JSON.stringify(detail)}`);
  }
}

async function captureStdout(run: () => Promise<void>): Promise<Record<string, unknown>[]> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = (
    chunk: unknown,
  ) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await run();
  } finally {
    (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write =
      original as unknown as (chunk: unknown) => boolean;
  }
  return chunks.map((line) => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch {
      return {};
    }
  });
}

function parentToolTexts(run: { agent: { state: { messages: unknown[] } } }, toolName: string): string[] {
  return (run.agent.state.messages as Array<{ role?: string; toolName?: string; content?: unknown }>)
    .filter((message) => message.role === "toolResult" && message.toolName === toolName)
    .map((message) => contentText(message.content));
}

const preRun = await resolveSession("th-e2e", undefined, ws);
preRun.approvalLevel = "auto";
preRun.cacheWarmer = undefined;

const frames = await captureStdout(async () => {
  await dispatchPrompt("e2e-session-parent", {
    type: "prompt",
    text: "delegate the calculation to a new conversation, then wait for it",
    threadId: "th-e2e",
    cwd: ws,
  });
});

const createTexts = parentToolTexts(preRun, "session_create");
const waitTexts = parentToolTexts(preRun, "session_wait");
check("parent called session_create once", createTexts.length === 1, createTexts);
const created = (() => {
  try {
    return JSON.parse(createTexts[0] ?? "{}") as { sessionId?: string; requestId?: string };
  } catch {
    return {};
  }
})();
check("session_create returned ids", Boolean(created.sessionId && created.requestId), created);

const childId = created.sessionId ?? "";
const rows = await sessionList();
const childRow = rows.find((row) => row.id === childId);
check("child session appears in the session index", Boolean(childRow), childRow);
check("child session shares the parent workspace", childRow?.cwd === ws, childRow?.cwd);

const childTranscript = childId ? readTranscript(childId) : [];
const childAssistantText = childTranscript
  .map((row) => row.agent as { role?: string; content?: unknown })
  .filter((message) => message.role === "assistant")
  .map((message) => contentText(message.content))
  .join("\n");
check("child transcript contains the deterministic answer", childAssistantText.includes("42"), childAssistantText);

const waitResult = (() => {
  try {
    return JSON.parse(waitTexts[0] ?? "{}") as {
      status?: string;
      operations?: Array<{ status?: string; finalText?: string }>;
    };
  } catch {
    return {};
  }
})();
check("session_wait completed", waitResult.status === "completed", waitResult);
check(
  "session_wait carries the child result",
  waitResult.operations?.[0]?.status === "completed" &&
    waitResult.operations?.[0]?.finalText === "42",
  waitResult.operations,
);

const childRun = findRunBySession(childId)?.run;
const childTools = childRun ? (childRun.agent.state.tools ?? []) : [];
check("child run is marked as a delegated conversation", childRun?.controlDepth === 1, childRun?.controlDepth);
check(
  "child conversation has no session tools",
  Boolean(childRun) && !childTools.some((tool) => tool.name.startsWith("session_")),
  childTools.map((tool) => tool.name),
);

const createdFrame = frames.some(
  (frame) => frame.type === "sessions_changed" && frame.op === "created" && frame.sessionId === childId,
);
const childEvents = frames.filter((frame) => frame.type === "thread_event" && frame.sessionId === childId);
const childStarted = childEvents.some(
  (frame) => (frame.event as { type?: string } | undefined)?.type === "agent_start",
);
const childEnded = childEvents.some(
  (frame) => (frame.event as { type?: string } | undefined)?.type === "agent_end",
);
check("sessions_changed(created) was broadcast for the child", createdFrame);
check("child thread_event agent_start/agent_end were broadcast", childStarted && childEnded, {
  started: childStarted,
  ended: childEnded,
});

// Phase 2 工具：在真实子会话上走读取 / 分叉 / 改名 / 归档。
const read = await readSession(preRun, { sessionId: childId });
check("session_read sees the child transcript", read.messages.some((message) => message.text === "42"), read);
const forked = await forkSession(preRun, { sessionId: childId }, "e2e-fork");
check("session_fork creates a new conversation", forked.status === "created" && Boolean(forked.sessionId), forked);
const renamed = await renameSession(
  preRun,
  { sessionId: childId, title: "E2E child" },
  "e2e-rename",
);
check("session_rename applies", renamed.status === "applied", renamed);
const archived = await archiveSession(
  preRun,
  { sessionId: childId, archived: true },
  "e2e-archive",
);
check("session_archive applies", archived.status === "applied", archived);
const afterArchive = (await sessionList()).find((row) => row.id === childId);
check("child conversation is archived in the index", afterArchive?.archived === 1, afterArchive?.archived);

const parentMessages = preRun.agent.state.messages as Array<{ role?: string; content?: unknown }>;
const parentFinalText = [...parentMessages]
  .reverse()
  .find((message) => message.role === "assistant");
check(
  "parent produced its final answer",
  contentText(parentFinalText?.content).includes("parent done"),
  contentText(parentFinalText?.content),
);

/* ------------------------- 场景：不 wait，完成后自动回投 ------------------------- */

// 第二个父会话：只 create、不 wait，回合直接收尾；子会话完成后结果经内部
// 报告通道投回父会话，父会话新开一轮读到它。
const detachedRun = await resolveSession("th-e2e-detached", undefined, ws);
detachedRun.approvalLevel = "auto";
detachedRun.cacheWarmer = undefined;
await dispatchPrompt("e2e-session-detached", {
  type: "prompt",
  text: "E2E_DETACHED_START delegate the calculation; do not wait, report back later",
  threadId: "th-e2e-detached",
  cwd: ws,
});

const detachedMessageTexts = (): string[] =>
  (detachedRun.agent.state.messages as Array<{ role?: string; content?: unknown }>)
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => contentText(message.content));

async function waitForDetachedReport(timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const texts = detachedMessageTexts();
    if (
      texts.some((text) => text.includes("[[subagent-report]]") && text.includes("42")) &&
      texts.some((text) => text.includes("child reported 42"))
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timeout waiting for auto report delivery; texts=${detachedMessageTexts().join(" | ")}`);
}

await waitForDetachedReport();
const reportMessages = detachedMessageTexts().filter((text) =>
  text.includes("[[subagent-report]]"),
);
check(
  "detached child result is delivered back to the parent as one internal report",
  reportMessages.length === 1 &&
    reportMessages[0]!.includes("42") &&
    detachedMessageTexts().some((text) => text.includes("child reported 42")),
  reportMessages,
);



clearTodoState("th-e2e");
clearTodoState("th-e2e-detached");
rmSync(tmp, { recursive: true, force: true });
console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);

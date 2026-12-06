/**
 * 跨会话调度工具组（Phase 1）。
 *
 * 只负责模型可见 schema、参数校验和结果映射；真正的创建/派发/等待/中止在
 * sessions/session-control.ts。工具只在 agent/goal 模式挂在 run.subagentTools，
 * plan/ask 不注册；子会话 controlDepth=1 时 builder 直接返回空表。
 */
import { arr, bool, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Running } from "../types";
import {
  archiveSession,
  createSession,
  forkSession,
  interruptSession,
  isSessionControlEligible,
  listSessions,
  readSession,
  renameSession,
  sendToSession,
  waitForOperations,
  type SessionArchiveInput,
  type SessionCreateInput,
  type SessionForkInput,
  type SessionInterruptInput,
  type SessionListInput,
  type SessionReadInput,
  type SessionRenameInput,
  type SessionSendInput,
  type SessionWaitInput,
} from "../sessions/session-control";

const SESSION_LIST_TOOL = "session_list";
const SESSION_READ_TOOL = "session_read";
const SESSION_CREATE_TOOL = "session_create";
const SESSION_SEND_TOOL = "session_send";
const SESSION_WAIT_TOOL = "session_wait";
const SESSION_INTERRUPT_TOOL = "session_interrupt";
const SESSION_FORK_TOOL = "session_fork";
const SESSION_RENAME_TOOL = "session_rename";
const SESSION_ARCHIVE_TOOL = "session_archive";

function textResult(value: unknown, details: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    details,
  };
}

function errorResult(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text }],
    details: { error: text },
    isError: true as const,
  };
}

const retryOf = () =>
  opt(
    str({
      description:
        "Only when retrying a request whose result was inconclusive: pass the requestId from that call's result. Leave it out otherwise, and never invent one.",
    }),
  );

export function buildSessionControlTools(run: Running): AgentTool[] {
  if (!isSessionControlEligible(run)) return [];

  const listTool: AgentTool = {
    name: SESSION_LIST_TOOL,
    label: "List Conversations",
    description:
      "List independent conversations in this conversation's project or workspace. Use it to find an existing conversation before session_send. Case-insensitive title substring; does not search message bodies, resume a runtime, or navigate.",
    parameters: obj({
      query: opt(str({ description: "Case-insensitive title substring. Omit to list recent conversations." })),
      archived: opt(
        union([lit("exclude"), lit("include"), lit("only")], {
          description: 'Default "exclude". Use "only" when the user explicitly asks for archived conversations.',
        }),
      ),
      limit: opt(num({ minimum: 1, maximum: 50, description: "Maximum rows to return (default 20)." })),
    }),
    replay: "safe",
    execute: async (_toolCallId, params) => {
      try {
        const result = await listSessions(run, params as SessionListInput);
        return textResult(result, result);
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  const readTool: AgentTool = {
    name: SESSION_READ_TOOL,
    label: "Read Conversation",
    description:
      "Read the visible user/assistant messages of a conversation in this project. Returns a stable `seq` per message; use it as the fork point for session_fork. Does not resume a runtime, mark messages read, or navigate. Long histories are paged with `afterSeq`.",
    parameters: obj({
      sessionId: str({
        minLength: 1,
        description: "The conversation id from session_list, session_create or an earlier session_send result.",
      }),
      limit: opt(num({ minimum: 1, maximum: 200, description: "Maximum messages to return (default 50)." })),
      afterSeq: opt(num({ minimum: 0, description: "Return messages after this seq (the previous result's nextSeq)." })),
    }),
    replay: "safe",
    execute: async (_toolCallId, params) => {
      try {
        const result = await readSession(run, params as SessionReadInput);
        return textResult(result, result);
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  const createTool: AgentTool = {
    name: SESSION_CREATE_TOOL,
    label: "Create Conversation",
    description:
      "Create a NEW independent conversation in this conversation's project and send its first prompt immediately. It has its own history, title and permissions and does NOT inherit this conversation's context. Use it only when the user explicitly asks to open or delegate to another conversation, or wants work to continue in a separate persistent thread; for subagent work that should return in this turn, use Task instead. Returns sessionId and requestId. Accepted is not completion — call session_wait for the result, and do not retry with a new requestId after an inconclusive result.",
    parameters: obj({
      prompt: str({
        minLength: 1,
        description:
          "The complete first brief for the new conversation. It cannot see this conversation, so state the goal, relevant paths/facts, and what to report back.",
      }),
      retryOf: retryOf(),
    }),
    replay: "never",
    execute: async (toolCallId, params) => {
      try {
        const result = await createSession(run, params as SessionCreateInput, toolCallId);
        return textResult(result, result);
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  const sendTool: AgentTool = {
    name: SESSION_SEND_TOOL,
    label: "Send To Conversation",
    description:
      "Send a follow-up prompt to an existing independent conversation. The target keeps its own model, mode and permissions; a busy conversation queues the input in its FIFO. Use session_list first when the user refers to an existing conversation by name, and session_wait to find out when this input finishes. Accepted is not completion.",
    parameters: obj({
      sessionId: str({
        minLength: 1,
        description:
          "The target conversation id from session_list or an earlier session_create result. Never invent one.",
      }),
      prompt: str({
        minLength: 1,
        description: "The follow-up message. The target does not automatically see this conversation's history.",
      }),
      retryOf: retryOf(),
    }),
    replay: "never",
    execute: async (toolCallId, params) => {
      try {
        const result = await sendToSession(run, params as SessionSendInput, toolCallId);
        return textResult(result, result);
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  const waitTool: AgentTool = {
    name: SESSION_WAIT_TOOL,
    label: "Wait For Conversations",
    description:
      "Wait for operations returned by session_create or session_send. `needs_attention` means the target is waiting for the user (approval or question): report it and never answer for them. A timed-out wait is not a failure — the target keeps running. timeoutMs=0 returns a snapshot now. Cancelling this wait does not stop the target; use session_interrupt for that.",
    parameters: obj({
      operations: arr(
        obj({
          sessionId: str({
            minLength: 1,
            description: "The session that returned this operation, exactly as reported.",
          }),
          requestId: str({
            minLength: 1,
            description:
              "The requestId from the session_create or session_send result. Do not rebuild or invent it.",
          }),
        }),
        {
          minItems: 1,
          maxItems: 20,
          description: "Operations to wait on. Replay the values from the create/send results.",
        },
      ),
      mode: union([lit("all"), lit("any")], {
        description: 'Defaults to "all"; "any" returns when the first target finishes or needs attention.',
      }),
      timeoutMs: opt(
        num({
          minimum: 0,
          maximum: 300_000,
          description: "Maximum wait in milliseconds (default 30000, max 300000); 0 returns a snapshot now.",
        }),
      ),
    }),
    executionMode: "sequential",
    replay: "safe",
    execute: async (_toolCallId, params, signal) => {
      try {
        const raw = params as Partial<SessionWaitInput>;
        const result = await waitForOperations(
          run,
          {
            operations: Array.isArray(raw.operations) ? raw.operations : [],
            mode: raw.mode === "any" ? "any" : "all",
            timeoutMs: typeof raw.timeoutMs === "number" ? raw.timeoutMs : 30_000,
          },
          signal,
        );
        return textResult(result, result);
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  const interruptTool: AgentTool = {
    name: SESSION_INTERRUPT_TOOL,
    label: "Interrupt Conversation",
    description:
      "Stop only the execution identified by requestId. The conversation keeps its history and can be continued later. Queued inputs behind it follow the normal stop policy. Does not require approval.",
    parameters: obj({
      sessionId: str({
        minLength: 1,
        description: "The target conversation id, exactly as reported by session_list, session_create or session_send.",
      }),
      requestId: str({
        minLength: 1,
        description:
          "The requestId of the execution to stop, from the session_create or session_send result or the session_wait snapshot.",
      }),
    }),
    executionMode: "sequential",
    replay: "never",
    execute: async (_toolCallId, params) => {
      try {
        const result = await interruptSession(run, params as SessionInterruptInput);
        return textResult(result, result);
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  const forkTool: AgentTool = {
    name: SESSION_FORK_TOOL,
    label: "Fork Conversation",
    description:
      "Fork a conversation at a stable message boundary into a NEW independent conversation. It copies the visible transcript up to `upToSeq` (the seq returned by session_read) and does not send a prompt. The new conversation inherits the source model/thinking level but not its mode or permission approvals.",
    parameters: obj({
      sessionId: str({
        minLength: 1,
        description: "The source conversation id. Forking the current conversation is allowed.",
      }),
      upToSeq: opt(
        num({
          minimum: 0,
          description:
            "Only copy messages with seq <= this value. Omit to fork the whole persisted transcript.",
        }),
      ),
      retryOf: retryOf(),
    }),
    replay: "never",
    execute: async (toolCallId, params) => {
      try {
        const result = await forkSession(run, params as SessionForkInput, toolCallId);
        return textResult(result, result);
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  const renameTool: AgentTool = {
    name: SESSION_RENAME_TOOL,
    label: "Rename Conversation",
    description:
      "Set a conversation's title. Use it when the user asks to rename a conversation or when a delegated conversation's purpose should be clear in the sidebar.",
    parameters: obj({
      sessionId: str({
        minLength: 1,
        description: "The conversation id. Renaming the current conversation is allowed.",
      }),
      title: str({ minLength: 1, description: "The new title." }),
      retryOf: retryOf(),
    }),
    replay: "never",
    execute: async (toolCallId, params) => {
      try {
        const result = await renameSession(run, params as SessionRenameInput, toolCallId);
        return textResult(result, result);
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  const archiveTool: AgentTool = {
    name: SESSION_ARCHIVE_TOOL,
    label: "Archive Conversation",
    description:
      "Archive or restore a conversation without stopping its execution. Use it only when the user asks to archive/unarchive a conversation; the current conversation cannot archive itself.",
    parameters: obj({
      sessionId: str({
        minLength: 1,
        description: "The conversation id. The calling conversation cannot archive itself.",
      }),
      archived: bool({ description: "true to archive, false to restore." }),
      retryOf: retryOf(),
    }),
    replay: "never",
    execute: async (toolCallId, params) => {
      try {
        const result = await archiveSession(run, params as SessionArchiveInput, toolCallId);
        return textResult(result, result);
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  return [
    listTool,
    readTool,
    createTool,
    sendTool,
    waitTool,
    interruptTool,
    forkTool,
    renameTool,
    archiveTool,
  ];
}

/** 工具名集合（供文档/测试核对；注册本身由 buildSessionControlTools 决定）。 */
export const SESSION_CONTROL_TOOL_NAMES = new Set([
  SESSION_LIST_TOOL,
  SESSION_READ_TOOL,
  SESSION_CREATE_TOOL,
  SESSION_SEND_TOOL,
  SESSION_WAIT_TOOL,
  SESSION_INTERRUPT_TOOL,
  SESSION_FORK_TOOL,
  SESSION_RENAME_TOOL,
  SESSION_ARCHIVE_TOOL,
]);

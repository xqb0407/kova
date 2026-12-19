/**
 * PTC 子调用桥：把 Kova 的 AgentTool 包成脚本可见的 `tools.<name>(args)`。
 *
 * 关键约束：每次子调用都走 pi-agent-core 的 `runToolCall()`，因此参数校验、
 * `beforeToolCall`（审批/模式门控）、工具执行、`afterToolCall`（goal 证据、
 * PostToolUse 钩子）与模型直接调用完全同一条链。子调用的结果不写入
 * `agent.state.messages`，只回给脚本并记录在 run_code 的 details 里。
 */
import {
  type AgentContext,
  type AgentTool,
  type AgentToolCallOutcome,
  type AgentToolResult,
  runToolCall,
} from "@earendil-works/pi-agent-core";
import type {
  CodemodeJsonSchema,
  CodemodeTool,
  CodemodeToolContext,
} from "@earendil-works/pi-codemode";
import { pendingNamespaceOf } from "@earendil-works/pi-codemode/names";
import type {
  AssistantMessage,
  ImageContent,
  JsonObject,
  TextContent,
} from "@earendil-works/pi-ai";
import type { Running } from "../../types";
import { settleInteraction } from "../../sessions/pending-interactions";
import { isMcpDirectToolName } from "../../mcp/tool-name";
import { PtcScheduler, type PtcCallMode } from "./scheduler";

/**
 * 允许脚本子调用的内置工具。名字以 `buildTools()` 实际产出为准；缺失的工具会
 * 自动跳过，因此条件注册（记忆/知识库/MCP 未开启）不会把整个 PTC 拖挂。
 *
 * MCP 两条通道都开放：网关 `mcp`（search/describe/call，覆盖全部服务器）与
 * `expose: "direct"` 的直连工具（由 `isPtcChildTool` 按前缀放行，不逐个列举）。
 * 子调用仍走 `runToolCall`，审批/模式门控与模型直接调用完全同链。
 */
export const PTC_CHILD_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "WebFetch",
  "WebSearch",
  "kb_search",
  "kb_read",
  "memory_read",
  "memory_search",
  "search_external_files",
  "mcp",
]);

/** 脚本可见的子工具：内置白名单 + MCP 直连前缀。 */
export function isPtcChildTool(name: string): boolean {
  return PTC_CHILD_TOOL_NAMES.has(name) || isMcpDirectToolName(name);
}

/**
 * 并行安全子集：只读工具无共享可变状态。MCP 网关与直连工具都可能触写
 * （网关的 `call`、任意服务器工具），即使审批通过也不与其他调用交错——
 * 顺序调度，避免脚本写出「并行改同一资源」这种模型自己都没预料到的交错。
 */
export const PTC_PARALLEL_TOOL_NAMES: ReadonlySet<string> = new Set(
  [...PTC_CHILD_TOOL_NAMES].filter((name) => name !== "mcp"),
);

export const PTC_MAX_CHILD_CALLS = 100;
const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;

export type PtcChildCallStatus = "running" | "ok" | "error" | "cancelled";

export interface PtcChildCall {
  /** `<run_code toolCallId>/<n>`，与审批卡上的子调用 id 一致。 */
  id: string;
  name: string;
  /** 压缩后的参数 JSON，仅供 UI。 */
  args: string;
  status: PtcChildCallStatus;
  durationMs?: number;
  error?: string;
}

export interface PtcToolEnvelope {
  status: "ok" | "error" | "cancelled";
  isError: boolean;
  output: string;
  data?: unknown;
  images?: ImageContent[];
  error?: { code: string; message: string };
}

/**
 * pending 命名空间支持：脚本启动时工具表里还没有、但执行期间可能连上的
 * MCP 直连工具（`mcp__<server>__<tool>`）。由调用方注入，桥不直接依赖 MCP。
 */
export interface PtcPendingNamespaceSource {
  /** run_code 启动时仍无工具可装配的直连命名空间（`mcp__<server>`）。 */
  readonly names: readonly string[];
  /** 等命名空间握手完成（实现方负责超时与 abort）。 */
  waitFor(namespace: string, signal?: AbortSignal): Promise<void>;
  /** 握手后按脚本写下的名字解析出真正要执行的直连工具。 */
  resolve(namespace: string, name: string, signal?: AbortSignal): Promise<AgentTool>;
  /** 已连上的命名空间当前工具声明（供发现目录补列）；未连上返回 null。 */
  liveTools?(
    namespace: string,
  ): ReadonlyArray<{ name: string; description?: string; inputSchema: CodemodeJsonSchema }> | null;
}

export interface PtcChildBridge {
  /** 传给 CodemodeSandbox 的工具表。 */
  readonly tools: CodemodeTool[];
  /** 传给 CodemodeSandbox 的 pendingNamespaces（空 = 未启用）。 */
  readonly pendingNamespaces: readonly string[];
  /** 脚本调用 pending 命名空间里的工具：等待连接 → 解析 → 走同一套子调用链。 */
  executePending(name: string, args: unknown, signal: AbortSignal): Promise<PtcToolEnvelope>;
  /** 发现全局用：查询前先等这些 pending 命名空间（失败不抛出，交给 discover 报）。 */
  waitForPending(names: readonly string[], signal?: AbortSignal): Promise<void>;
  /** 发现目录的实时状态：仍 connecting 的命名空间 + 已连上命名空间的工具声明。 */
  pendingDiscovery(): {
    names: readonly string[];
    tools: ReadonlyArray<{
      name: string;
      description?: string;
      inputSchema: CodemodeJsonSchema;
    }>;
  };
  /** 当前子调用记录（含 running）。 */
  snapshot(): PtcChildCall[];
  /**
   * 脚本结束时收尾：把仍在运行的调用标成 cancelled（沙箱已 abort 它们的
   * per-call signal），并把本次 run_code 名下还没结算的审批卡按拒绝关掉——
   * 脚本的 deadline/abort 断不了挂在审批上的 runToolCall，不结算的话用户
   * 之后点「允许」就是把结果写给一个无人等待的调用。
   */
  finalize(): void;
}

export interface PtcChildBridgeOptions {
  run: Running;
  parentToolCallId: string;
  parentDescription?: string;
  /** 子调用开始/结束时触发，用于把 details.ptc 推给 UI。 */
  onChange?: () => void;
  /** pending 命名空间支持；缺省 = 不启用（行为与旧版一致）。 */
  pending?: PtcPendingNamespaceSource;
}

interface ParentCallInfo {
  parentToolCallId: string;
  parentDescription?: string;
}

/** 子调用 id → 父 run_code 信息；审批卡据此显示「来自 run_code」。 */
const parentByChildId = new Map<string, ParentCallInfo>();

export function ptcParentOf(childToolCallId: string): ParentCallInfo | undefined {
  return parentByChildId.get(childToolCallId);
}

export function createPtcChildBridge(options: PtcChildBridgeOptions): PtcChildBridge {
  const { run, parentToolCallId, parentDescription, onChange } = options;
  const childAgentTools = run.baseTools.filter((tool) => isPtcChildTool(tool.name));
  const scheduler = new PtcScheduler();
  const calls: PtcChildCall[] = [];
  let nextId = 1;
  let issued = 0;
  const assistantMessage = findAssistantMessage(run, parentToolCallId);
  const context: AgentContext = run.loopContext ?? {
    messages: run.agent.state.messages,
    tools: run.agent.state.tools,
  };

  const publish = () => onChange?.();

  const pending = options.pending;
  const pendingNames = pending?.names ?? [];
  const arrived = new Map<
    string,
    { name: string; description?: string; inputSchema: CodemodeJsonSchema }
  >();

  const waitForPending = async (
    names: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> => {
    if (!pending) return;
    const wanted = [...new Set(names)].filter((name) => pending.names.includes(name));
    if (wanted.length === 0) return;
    // 与上游一致：连接失败不在这里抛，交给 discover 把命名空间标回 connecting；
    // 真正调用工具时 resolve 会把失败原因带回脚本。
    await Promise.allSettled(wanted.map((name) => pending.waitFor(name, signal)));
  };

  const pendingDiscovery = (): {
    names: readonly string[];
    tools: ReadonlyArray<{
      name: string;
      description?: string;
      inputSchema: CodemodeJsonSchema;
    }>;
  } => {
    if (!pending) return { names: [], tools: [] };
    const tools = new Map(arrived);
    const names: string[] = [];
    for (const name of pending.names) {
      const live = pending.liveTools?.(name);
      if (live && live.length > 0) {
        for (const tool of live) tools.set(tool.name, tool);
        continue;
      }
      // 已通过 executePending 解析过：工具已经到了，只是桥拿不到完整 live 列表。
      if ([...arrived.keys()].some((toolName) => toolName.startsWith(`${name}__`))) continue;
      names.push(name);
    }
    return { names, tools: [...tools.values()] };
  };

  const executePending = async (
    name: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<PtcToolEnvelope> => {
    if (!pending) {
      throw new Error(
        `Tool "${name}" is not available: this script has no pending MCP namespaces.`,
      );
    }
    const source = pending;
    const namespace = pendingNamespaceOf(name, source.names);
    if (!namespace) {
      throw new Error(
        `Tool "${name}" is not available: it is not under a pending MCP namespace.`,
      );
    }
    // 先占一条子调用记录：等握手期间卡片就该显示 running（与直接工具一致）。
    const pendingTool: AgentTool = {
      name,
      label: name,
      description: `Tool "${name}" from the "${namespace}" MCP namespace; the server was still connecting when the script started.`,
      parameters: { type: "object", additionalProperties: true },
      execute: async (toolCallId, input, callSignal) => {
        const resolved = await source.resolve(namespace, name, callSignal ?? signal);
        arrived.set(resolved.name, {
          name: resolved.name,
          description: resolved.description,
          inputSchema: resolved.parameters as CodemodeJsonSchema,
        });
        return resolved.execute(toolCallId, input as never, callSignal);
      },
    };
    return executeChild(pendingTool, args, { signal }, {
      run,
      parentToolCallId,
      parentDescription,
      assistantMessage,
      context,
      agentTools: [...childAgentTools, pendingTool],
      scheduler,
      calls,
      publish,
      allocateId: () => `${parentToolCallId}/${nextId++}`,
      countIssued: () => ++issued,
      allowUnlisted: true,
    });
  };

  const tools: CodemodeTool[] = childAgentTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters as CodemodeJsonSchema,
    outputSchema: ptcEnvelopeSchema(tool.outputSchema as CodemodeJsonSchema | undefined),
    execute: async (args, callContext) =>
      executeChild(tool, args, callContext, {
        run,
        parentToolCallId,
        parentDescription,
        assistantMessage,
        context,
        agentTools: childAgentTools,
        scheduler,
        calls,
        publish,
        allocateId: () => `${parentToolCallId}/${nextId++}`,
        countIssued: () => ++issued,
      }),
  }));

  return {
    tools,
    pendingNamespaces: pendingNames,
    executePending,
    waitForPending,
    pendingDiscovery,
    snapshot: () => calls.map((call) => ({ ...call })),
    finalize: () => {
      let changed = false;
      for (const call of calls) {
        if (call.status !== "running") continue;
        call.status = "cancelled";
        changed = true;
      }
      // 脚本级 abort 断不了挂在审批上的子调用：把本次 run_code 名下的挂起卡
      // 按拒绝结算（与 modes.ts 的 clearApprovalsForDelegation 同一语义，但
      // 不 import modes——modes → 本模块已是既有依赖，反向 import 会成环）。
      // settleInteraction 单源在 pending-interactions，modes 也是从它拿的。
      for (const [approvalId, pending] of [...run.pendingToolApprovals]) {
        if (pending.parentToolCallId !== parentToolCallId) continue;
        run.pendingToolApprovals.delete(approvalId);
        settleInteraction(approvalId, "cancelled");
        pending.settledBy = "clear";
        pending.resolve({ approved: false, remember: false });
      }
      if (changed) publish();
    },
  };
}

interface ExecuteChildOptions {
  run: Running;
  parentToolCallId: string;
  parentDescription?: string;
  assistantMessage: AssistantMessage;
  context: AgentContext;
  agentTools: AgentTool[];
  scheduler: PtcScheduler;
  calls: PtcChildCall[];
  publish: () => void;
  allocateId: () => string;
  countIssued: () => number;
  /** pending 命名空间的工具不在启动时工具表里：跳过 stillListed 复检（模式门控仍生效）。 */
  allowUnlisted?: boolean;
}

async function executeChild(
  tool: AgentTool,
  args: unknown,
  callContext: CodemodeToolContext,
  options: ExecuteChildOptions,
): Promise<PtcToolEnvelope> {
  const issued = options.countIssued();
  if (issued > PTC_MAX_CHILD_CALLS) {
    return {
      status: "error",
      isError: true,
      output: `PTC refused this call after reaching the ${PTC_MAX_CHILD_CALLS}-call limit; it was not executed.`,
      error: {
        code: "PTC_TOOL_CALL_LIMIT_EXCEEDED",
        message: `PTC refused this call after reaching the ${PTC_MAX_CHILD_CALLS}-call limit; it was not executed.`,
      },
    };
  }

  // 脚本启动后用户可能切到 ask/plan（applyMode 已重建当前工具表）。子工具
  // 对象是启动时的快照，若只看它，脚本就能跨模式继续调用已被收走的 MCP
  // 写工具；每个子调用前按当前工具表复检，模式/配置切换对在跑脚本同样生效。
  // 注意 run_code 本身也可能因快照漂移残留在只读档的工具表里——所以除了
  // 「名字在不在表里」，还要按档位判：ask/plan/goal-协商期一律拒绝 MCP 子调用
  // （run_code 的脚本通道不该成为只读承诺的旁路）。
  const currentTools = options.run.agent.state.tools ?? [];
  const stillListed =
    options.allowUnlisted === true ||
    currentTools.some((candidate) => candidate.name === tool.name);
  const readOnlyMode =
    options.run.mode === "ask" || options.run.mode === "plan";
  if (!stillListed || (readOnlyMode && (tool.name === "mcp" || isMcpDirectToolName(tool.name)))) {
    const message =
      `Tool "${tool.name}" is not available in the current mode (${options.run.mode}); the script was started in a different mode. ` +
      "Stop this script and re-plan under the current mode.";
    return {
      status: "error",
      isError: true,
      output: message,
      error: { code: "PTC_TOOL_NOT_ALLOWED", message },
    };
  }

  const id = options.allocateId();
  const record: PtcChildCall = {
    id,
    name: tool.name,
    args: previewArgs(args),
    status: "running",
  };
  options.calls.push(record);
  options.publish();
  parentByChildId.set(id, {
    parentToolCallId: options.parentToolCallId,
    parentDescription: options.parentDescription,
  });

  const startedAt = performance.now();
  try {
    const outcome = await options.scheduler.run(
      callModeFor(tool.name),
      () =>
        runToolCall(
          {
            type: "toolCall",
            id,
            name: tool.name,
            arguments: (args ?? {}) as JsonObject,
          },
          {
            tools: options.agentTools,
            assistantMessage: options.assistantMessage,
            context: options.context,
            signal: callContext.signal,
            beforeToolCall: options.run.agent.beforeToolCall,
            afterToolCall: options.run.agent.afterToolCall,
          },
        ),
    );

    const envelope = toEnvelope(tool, outcome, callContext.signal);
    record.status = envelope.status;
    record.durationMs = performance.now() - startedAt;
    if (envelope.error) record.error = truncate(envelope.error.message, ERROR_PREVIEW_CHARS);
    options.publish();
    return envelope;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    record.status = callContext.signal.aborted ? "cancelled" : "error";
    record.durationMs = performance.now() - startedAt;
    record.error = truncate(message, ERROR_PREVIEW_CHARS);
    options.publish();
    return {
      status: record.status === "cancelled" ? "cancelled" : "error",
      isError: true,
      output: message,
      error: { code: "PTC_CHILD_FAILED", message },
    };
  } finally {
    parentByChildId.delete(id);
  }
}

function callModeFor(toolName: string): PtcCallMode {
  return PTC_PARALLEL_TOOL_NAMES.has(toolName) ? "parallel" : "sequential";
}

function toEnvelope(
  tool: AgentTool,
  outcome: AgentToolCallOutcome,
  signal: AbortSignal,
): PtcToolEnvelope {
  const output = textOf(outcome.result);
  const images = imageBlocks(outcome.result);
  const data = outcome.result.structuredContent;
  const cancelled = outcome.isError && signal.aborted;
  const message = output || `Tool "${tool.name}" failed`;
  if (!outcome.isError) {
    return {
      status: "ok",
      isError: false,
      output,
      ...(data !== undefined ? { data } : {}),
      ...(images.length > 0 ? { images } : {}),
    };
  }
  return {
    status: cancelled ? "cancelled" : "error",
    isError: true,
    output,
    ...(data !== undefined ? { data } : {}),
    ...(images.length > 0 ? { images } : {}),
    error: { code: cancelled ? "PTC_CANCELLED" : "PTC_TOOL_FAILED", message },
  };
}

function textOf(result: AgentToolResult<unknown>): string {
  return (result.content ?? [])
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function imageBlocks(result: AgentToolResult<unknown>): ImageContent[] {
  return (result.content ?? []).filter(
    (block): block is ImageContent => block.type === "image",
  );
}

export function ptcEnvelopeSchema(dataSchema: CodemodeJsonSchema | undefined): CodemodeJsonSchema {
  return {
    type: "object",
    properties: {
      status: { type: "string", enum: ["ok", "error", "cancelled"] },
      isError: { type: "boolean" },
      output: { type: "string" },
      // 始终声明 data：没有 outputSchema 的工具也可能返回 structuredContent。
      data: dataSchema ?? {},
      images: {
        type: "array",
        items: {
          type: "object",
          properties: {
            type: { type: "string" },
            data: { type: "string" },
            mimeType: { type: "string" },
          },
        },
      },
      error: {
        type: "object",
        properties: {
          code: { type: "string" },
          message: { type: "string" },
        },
      },
    },
    required: ["status", "isError", "output"],
  };
}

function previewArgs(args: unknown): string {
  if (args === undefined) return "";
  try {
    return truncate(JSON.stringify(args) ?? "", ARGS_PREVIEW_CHARS);
  } catch {
    return "";
  }
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/** 找到发起本次 run_code 的 assistant 消息；找不到时用合成的单调用消息。 */
function findAssistantMessage(run: Running, toolCallId: string): AssistantMessage {
  const messages = run.agent.state.messages;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const assistant = message as AssistantMessage;
    if (
      Array.isArray(assistant.content) &&
      assistant.content.some(
        (block) => block.type === "toolCall" && block.id === toolCallId,
      )
    ) {
      return assistant;
    }
  }
  // 正常运行中父消息必然已在 state.messages（agent loop 先 append assistant 再执行
  // 工具），这里基本不可达。不回退到「最后一条 assistant」——那可能带着别的批次，
  // modeBeforeToolCall 的批次独占检查会读错消息；synthetic 只有一个 toolCall，
  // 对批次检查是无害的。
  return syntheticAssistantMessage(run, toolCallId);
}

function syntheticAssistantMessage(run: Running, toolCallId: string): AssistantMessage {
  const model = run.agent.state.model;
  return {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: toolCallId,
        name: "run_code",
        arguments: {},
      },
    ],
    api: (model?.api ?? "openai-completions") as AssistantMessage["api"],
    provider: (model?.provider ?? "unknown") as AssistantMessage["provider"],
    model: model?.id ?? "unknown",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

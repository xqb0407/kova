/**
 * MCP 网关工具（代理模式）：一个 `mcp` 工具覆盖全部服务器的工具面。
 * 没有任何启用服务器时 buildTools 不注入本工具（避免模型白调一次才拿到
 * 空清单）；服务器启停/增删后由协议层重建活会话工具表。有启用服务器时
 * 工具表保持字节级稳定（提示词前缀缓存的前提）。
 *
 * 动作：
 * - search  按关键词在工具索引里找工具（不连接，断连可用），带权重排名；
 *           结果内联参数摘要，复杂 schema 附原文，参数清楚时可直接 call
 * - describe 看单个工具的完整 JSON Schema（search 摘要不够时用）
 * - call    执行：懒连接 → 白名单校验 → 审批（完全访问档放行 / 审批级别放行 /
 *           approveTools glob / 本机清单 / 本会话清单豁免）→ 调用 → 输出防护
 * - status  各服务器连接状态
 *
 * 工具全名约定 `<server>__<tool>`：search 结果即返回全名，describe/call 接受全名。
 * 解析不是朴素 split（名字里可含下划线），而是对已知服务器集合做最长前缀匹配。
 *
 * 审批回路与 Question 同构（question-tools.ts）：execute 内挂起 Promise →
 * sendEventChunk 推 data-toolApproval chunk（复用前端既有审批卡）→ protocol 的
 * tool_confirm 结算（先 run 内审批、回退本模块挂起表）→ 放行或拦截。
 */
import { lit, map, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { relative } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { sendEventChunk } from "../protocol/stream";
import {
  beginInteraction,
  sessionForThread,
  settleInteraction,
} from "../sessions/pending-interactions";
import {
  activeMcpServers,
  loadMcpServers,
  loadMcpServersSync,
  type McpServerDef,
} from "./mcp-config";
import {
  getValidServerMeta,
  getValidToolCount,
  getValidTools,
  isToolVisibleToApp,
  isToolVisibleToModel,
  type McpServerMeta,
  type McpToolMeta,
} from "./mcp-cache";
import { shouldUseTask } from "./mcp-tasks";
import { getMcpTask } from "./mcp-task-store";
import type { ApprovalLevel } from "../types";
import type { JsonValue } from "@earendil-works/pi-ai";
import { mcpManager, type McpServerState } from "./mcp-manager";
import { findToolNamed } from "@earendil-works/pi-codemode/names";
import type { CodemodeJsonSchema } from "@earendil-works/pi-codemode";
import {
  boundMcpResult,
  guardMcpText,
  splitMcpContent,
  splitResourceContents,
  type McpCallResult,
} from "./mcp-output-guard";
import { getAutomationPolicy } from "../automation/policy";
import { loadWriteRoots, rememberMcpTool } from "../permissions/write-roots";
import {
  autoReviewDenyReason,
  runAutoReview,
  type ReviewSessionFacts,
} from "../permissions/auto-review";
import { logAt, logErr } from "../log";
import { needsRawSchema, summarizeInputSchema } from "./mcp-schema-summary";
import { truncateUtf8 } from "../utils/text";
import {
  approveMcpToolForSession,
  isSessionApprovedMcpTool,
} from "./session-approvals";
import { MCP_DIRECT_TOOL_PREFIX } from "./tool-name";

/** search 返回条数上限（与 grep 的 MAX_MATCH_ENTRIES 同哲学：有界） */
const SEARCH_LIMIT_DEFAULT = 12;
const SEARCH_LIMIT_MAX = 40;
/** resources/prompts 列表上限（网关结果直接进模型上下文） */
const CAPABILITY_LIMIT_DEFAULT = 20;
const CAPABILITY_LIMIT_MAX = 100;
/** search 结果总文本预算：与调用输出防护同量级，防止工具多时撑爆上下文 */
const SEARCH_OUTPUT_MAX_BYTES = 8 * 1024;
/** 前 N 条命中在摘要不够用时内联原始 schema */
const SEARCH_RAW_SCHEMA_TOP_N = 3;
/** 单条内联原始 schema 的字节上限；超过则只留摘要 */
const SEARCH_RAW_SCHEMA_MAX_BYTES = 1200;
/** search 结果里单条命中的 description / 参数摘要上限 */
const SEARCH_DESCRIPTION_MAX_BYTES = 300;
const SEARCH_PARAMS_MAX_BYTES = 320;

// ---------------------------------------------------------------------------
// 全名解析与审批 glob
// ---------------------------------------------------------------------------

/** 工具全名 <server>__<tool> */
export function mcpToolFullName(server: string, tool: string): string {
  return `${server}__${tool}`;
}

/**
 * 全名 → (server, tool)。名字可含下划线，朴素 split 有歧义；对已知服务器集合
 * 做最长前缀匹配（server 名本身经 NAME_RE 约束，不会包含 "__"）。
 */
export function parseMcpToolFullName(
  fullName: string,
  serverNames: readonly string[],
): { server: string; tool: string } | null {
  const candidates = serverNames
    .filter((s) => fullName.startsWith(`${s}__`))
    .sort((a, b) => b.length - a.length);
  const server = candidates[0];
  if (server) {
    const tool = fullName.slice(server.length + 2);
    return tool ? { server, tool } : null;
  }
  // Codex 技能里常用 `server.tool` 写法：没有 `server__tool` 命中时按点号
  // 做同样的最长前缀匹配，避免模型按技能原文调用时直接报未知工具。
  const dotCandidates = serverNames
    .filter((s) => fullName.startsWith(`${s}.`))
    .sort((a, b) => b.length - a.length);
  const dotServer = dotCandidates[0];
  if (!dotServer) return null;
  const dotTool = fullName.slice(dotServer.length + 1);
  return dotTool ? { server: dotServer, tool: dotTool } : null;
}

/** approveTools 的 glob → 正则（只支持 * 与 ?，大小写不敏感） */
export function globToRegExpLoose(pattern: string): RegExp {
  let re = "";
  for (const ch of pattern) {
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

/**
 * 服务器 enabledTools 白名单（M2.2）是否放行该工具。授权面收窄：
 * 只匹配裸名与全名（大小写不敏感）；未声明 = 全放行（不过滤）。
 * **只有非工作区层产生效力**——生效判定收口在 executeCall / buildToolIndex，
 * 本函数是纯匹配。
 */
export function isToolEnabledBy(def: McpServerDef, toolName: string): boolean {
  const bare = toolName.startsWith(`${def.name}__`)
    ? toolName.slice(def.name.length + 2)
    : toolName;
  const candidates =
    bare === toolName ? [toolName, mcpToolFullName(def.name, toolName)] : [toolName, bare];
  const matches = (globs: string[] | undefined): boolean =>
    Boolean(
      globs?.some((glob) => {
        const re = globToRegExpLoose(glob);
        return candidates.some((c) => re.test(c));
      }),
    );
  // Codex disabled_tools 先剔除，再按 enabled_tools 白名单收窄
  if (matches(def.disabledTools)) return false;
  if (!def.enabledTools?.length) return true;
  return matches(def.enabledTools);
}

/** 服务器 approveTools 是否放行该工具（同时匹配全名与裸名，大小写不敏感） */
export function isToolApprovedBy(def: McpServerDef, toolName: string): boolean {
  if (!def.approveTools?.length) return false;
  const bare = toolName.startsWith(`${def.name}__`)
    ? toolName.slice(def.name.length + 2)
    : toolName;
  const candidates = bare === toolName ? [toolName, mcpToolFullName(def.name, toolName)] : [toolName, bare];
  return def.approveTools.some((glob) => {
    const re = globToRegExpLoose(glob);
    return candidates.some((c) => re.test(c));
  });
}

// ---------------------------------------------------------------------------
// 搜索排名（字段加权：名 12 / 服务器 8 / 描述 5；精确>前缀>包含）
//   查询按空白/逗号分词：多词查询取「或」，命中词越多的条目分越高。
//   上一版把整串当一个子串匹配，"sql query database" 这类自然语言查询必然
//   0 命中，模型只能换词重试（现场：dbx 已 ready 却 search 不到，连撞 4 次）。
// ---------------------------------------------------------------------------

export type ToolIndexEntry = { server: string; def: McpServerDef; tool: McpToolMeta };

const FIELD_WEIGHTS: Array<{ get: (t: ToolIndexEntry) => string; weight: number }> = [
  { get: (t) => t.tool.name, weight: 12 },
  { get: (t) => t.server, weight: 8 },
  { get: (t) => t.tool.description ?? "", weight: 5 },
];

/** 查询分词：空白 / 中英文逗号切分，小写去空 */
function queryTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[\s,，]+/u)
    .filter(Boolean);
}

/** 单字段对单 token 的加权命中：精确 > 前缀 > 包含 */
function fieldTokenScore(value: string, token: string, weight: number): number {
  if (!value) return 0;
  if (value === token) return weight * 10;
  if (value.startsWith(token)) return weight * 6;
  if (value.includes(token)) return weight * 3;
  return 0;
}

export function scoreToolEntry(entry: ToolIndexEntry, query: string): number | null {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return null;
  const full = mcpToolFullName(entry.server, entry.tool.name).toLowerCase();
  let score = 0;
  let hits = 0;
  for (const token of tokens) {
    let tokenScore = 0;
    for (const { get, weight } of FIELD_WEIGHTS) {
      tokenScore += fieldTokenScore(get(entry).toLowerCase(), token, weight);
    }
    // 全名命中加分（server__tool 整体包含该 token）
    if (full.includes(token)) tokenScore += 4;
    if (tokenScore > 0) {
      score += tokenScore;
      hits += 1;
    }
  }
  if (hits === 0) return null;
  // 全部词命中的条目排在「只蹭到一个词」的前面
  if (hits === tokens.length && tokens.length > 1) score += 10 * tokens.length;
  return score;
}

/** 汇集启用服务器的工具索引（已连接用池内实时清单，未连接用元数据缓存）。
 *  allowedServers 非空时索引只收白名单内的服务器——子代理的作用域网关靠它收窄。 */
async function buildToolIndex(
  cwd: string | undefined,
  allowedServers?: readonly string[],
): Promise<ToolIndexEntry[]> {
  const allowed = allowedServers?.length ? new Set(allowedServers) : undefined;
  const defs = await activeMcpServers(cwd);
  const index: ToolIndexEntry[] = [];
  for (const def of defs) {
    if (allowed && !allowed.has(def.name)) continue;
    // 工作区层的 enabledTools/disabledTools 不产生效力（仓库不能决定本机工具面）
    const whitelistActive =
      def.layer !== "workspace" && Boolean(def.enabledTools?.length || def.disabledTools?.length);
    const tools = mcpManager.getLiveTools(def) ?? getValidTools(def) ?? [];
    for (const tool of tools) {
      // visibility:["app"] 的工具只允许 MCP App 调用，不能进模型索引
      if (!isToolVisibleToModel(tool)) continue;
      if (whitelistActive && !isToolEnabledBy(def, tool.name)) continue;
      index.push({ server: def.name, def, tool });
    }
  }
  return index;
}

// ---------------------------------------------------------------------------
// 审批挂起（模块级表，照抄 question-tools 形态）
// ---------------------------------------------------------------------------

/** 审批卡上「记住」的作用域：本会话（内存）/ 本项目（local 文件）/ 所有项目（用户级） */
export type McpRememberScope = "session" | "project" | "user";

type PendingMcpApproval = {
  threadId: string;
  resolve: (decision: {
    approved: boolean;
    remember: boolean;
    scope?: McpRememberScope;
  }) => void;
};
const pendingMcpApprovals = new Map<string, PendingMcpApproval>();

/**
 * protocol tool_confirm 的回退结算：返回是否存在。
 *
 * remember 只在批准时有意义，且落盘失败**不能让这次调用失败**——用户批准的是
 * 「执行」，记住只是附带的账（与 modes.ts 逐工具审批同一处理）。
 */
export function resolveMcpApproval(
  approvalId: string,
  approved: boolean,
  remember = false,
  scope?: McpRememberScope,
): boolean {
  const pending = pendingMcpApprovals.get(approvalId);
  if (!pending) return false;
  pendingMcpApprovals.delete(approvalId);
  settleInteraction(approvalId, approved ? "approved" : "denied");
  pending.resolve({ approved, remember: approved && remember, scope });
  return true;
}

/** 用户 Stop / 新 prompt 的兜底清理：按拒绝结算，防 execute 永久挂起 */
export function cancelPendingMcpApprovals(threadId: string): void {
  for (const [id, entry] of [...pendingMcpApprovals]) {
    if (entry.threadId !== threadId) continue;
    pendingMcpApprovals.delete(id);
    settleInteraction(id, "cancelled");
    entry.resolve({ approved: false, remember: false });
  }
}

/** 测试钩子：挂起表规模 */
export const pendingMcpApprovalCount = () => pendingMcpApprovals.size;

/** 测试钩子：指定审批是否仍在挂起 */
export const hasPendingMcpApproval = (approvalId: string) =>
  pendingMcpApprovals.has(approvalId);

// ---------------------------------------------------------------------------
// 网关工具
// ---------------------------------------------------------------------------

function textResult(text: string, details?: unknown, structuredContent?: unknown) {
  return {
    content: [{ type: "text" as const, text }],
    details,
    ...(structuredContent !== undefined
      ? { structuredContent: structuredContent as JsonValue }
      : {}),
  };
}

/**
 * 失败结果：顶层 `isError` 是 runToolCall 与 PTC 脚本读取的唯一失败信号。
 * 只把 isError 写进 details 的话，脚本会看到 status:"ok"、继续执行依赖成功
 * 结果的步骤——审批拒绝、服务端错误、参数错误都必须走这里。
 */
function errorResult(text: string, details?: unknown) {
  return {
    content: [{ type: "text" as const, text }],
    details,
    isError: true as const,
  };
}

export async function findServerDef(
  cwd: string | undefined,
  serverName: string,
): Promise<McpServerDef | null> {
  const defs = await activeMcpServers(cwd);
  return defs.find((d) => d.name === serverName) ?? null;
}

/**
 * 网关的作用域选项。allowedServers 非空即"白名单网关"——只暴露列出的服务器，
 * 其余一律拒绝。主代理侧不传（等价于无限制，保持既有行为）。
 */
export type McpToolScope = {
  /** 白名单服务器名；空/缺省 = 不限制 */
  allowedServers?: readonly string[];
  /** 白名单里当前并不存在的服务器名——出现在拒绝文案里，帮模型自我纠正 */
  allowedNames?: readonly string[];
};

export function buildMcpTool(
  cwd: string,
  threadId: string,
  scope?: McpToolScope,
  /**
   * 当前会话的审批档位。传闭包而非取值：档位可在会话中途改（`set_mode`），
   * 闭包在 execute 运行时才解引用 `run`，天然读到最新值——一份快照会漂移，
   * 而漂移的方向恰恰是权限被静默放宽。
   *
   * 缺省视为 `ask`（逐次审批）：宁可多问，不默认放行。
   */
  getApprovalLevel?: () => ApprovalLevel,
  /**
   * AI 审查档（review）所需的会话事实（闭包，运行期才解引用 run）：档位与模型
   * 都可在会话中途改，传值会漂。缺省 = 审查拿不到模型 → 落到审批卡。
   */
  getReviewFacts?: () => ReviewSessionFacts,
): AgentTool {
  // 会话装配预连：eager 服务器后台握手（fire-and-forget，不阻塞装配；
  // 失败由连接池落退避/日志/审计，lazy 服务器维持首调才连）
  void activeMcpServers(cwd)
    .then((defs) => {
      mcpManager.prewarm(defs);
      // 所有缺缓存的启用服务器（含非插件 lazy）后台预热一次目录，避免首次
      // search 看不到工具；有界并发/上限，失败交给连接池退避。
      mcpManager.warmMissingCatalog(defs, { concurrency: 2, maxServers: 8 });
    })
    .catch(() => {});
  const scoped = scope?.allowedServers?.length ? scope.allowedServers : undefined;
  return {
    name: "mcp",
    label: "MCP",
    description: [
      "Use tools and context from configured MCP servers (external integrations: databases, browsers, SaaS APIs). " +
        'Workflow: mcp({ action: "search", query: "..." }) to discover tools (returns full names like `server__tool` plus their parameters), ' +
        'or mcp({ action: "search", query: "select:<server__tool>[,<server__tool>]" }) to load tools by exact name, ' +
        'then mcp({ action: "call", tool: "server__tool", args: "{...}" }) to execute. ' +
        'Use mcp({ action: "describe", tool: "server__tool" }) only when a tool was not in the search results or its parameter summary looks incomplete (nested/complex schemas). ' +
        "args is a JSON object serialized as a string. " +
        'mcp({ action: "resources", server: "..." }) lists resource URIs, and mcp({ action: "resource_read", server: "...", uri: "..." }) reads one. ' +
        'mcp({ action: "prompts", server: "..." }) lists server prompts, and mcp({ action: "prompt_get", server: "...", prompt: "...", args: "{...}" }) renders one. ' +
        'mcp({ action: "status" }) lists configured servers and their connection state. ' +
        'If search reports pending servers (still connecting/needs auth), call mcp({ action: "wait", server?: "...", timeoutMs?: 10000 }) to wait (bounded) for them, or retry search later.',
      scoped
        ? `Scope: you may ONLY use these servers: ${scoped.join(", ")}. Calls to any other server are rejected before they run — search, resources, prompts and status are filtered to this list too.`
        : "",
    ]
      .filter(Boolean)
      .join("\n"),
    parameters: obj({
      action: union([
        lit("search"),
        lit("describe"),
        lit("call"),
        lit("status"),
        lit("wait"),
        lit("resources"),
        lit("resource_read"),
        lit("prompts"),
        lit("prompt_get"),
        lit("task_status"),
        lit("task_result"),
        lit("task_cancel"),
      ]),
      taskId: opt(
        str({
          description:
            "task_status/task_result/task_cancel: taskId from a pending task call result",
        }),
      ),
      query: opt(
        str({
          description:
            "search/resources/prompts: keywords to filter results (name, server, description or URI). " +
            "For search, `select:<server__tool>[,<server__tool>]` loads tools by exact name.",
        }),
      ),
      tool: opt(
        str({
          description: "describe/call: full tool name `server__tool` from search results",
        }),
      ),
      server: opt(
        str({
          description:
            "resources/resource_read/prompts/prompt_get: MCP server name; omit to list across all servers",
        }),
      ),
      uri: opt(
        str({
          description: "resource_read: resource URI from mcp({ action: \"resources\" })",
        }),
      ),
      prompt: opt(
        str({
          description: "prompt_get: prompt name from mcp({ action: \"prompts\" })",
        }),
      ),
      args: opt(
        str({
          description:
            'call/prompt_get: JSON object string, e.g. "{\\"text\\": \\"hi\\"}" or "{\\"topic\\": \\"MCP\\"}"',
        }),
      ),
      limit: opt(
        num({
          description: `search/resources/prompts: max results (default ${SEARCH_LIMIT_DEFAULT}/${CAPABILITY_LIMIT_DEFAULT}, max ${SEARCH_LIMIT_MAX}/${CAPABILITY_LIMIT_MAX})`,
        }),
      ),
      timeoutMs: opt(
        num({
          description:
            "wait: max wait in milliseconds (default 10000, clamp 500-30000); returns current statuses after timeout",
        }),
      ),
    }),
    execute: async (toolCallId, raw, signal) => {
      const params = raw as {
        action?: string;
        query?: string;
        tool?: string;
        server?: string;
        uri?: string;
        prompt?: string;
        args?: string;
        limit?: number;
        timeoutMs?: number;
      };
      switch (params.action) {
        case "search":
          return executeSearch(cwd, params, scope?.allowedServers);
        case "describe":
          return executeDescribe(cwd, params, scope?.allowedServers);
        case "wait":
          return executeWait(cwd, params, scope?.allowedServers, signal);
        case "call":
          return executeCall(
            cwd,
            threadId,
            toolCallId,
            params,
            signal,
            scope,
            getApprovalLevel,
            getReviewFacts,
          );
        case "status":
          return executeStatus(cwd, scope?.allowedServers);
        case "resources":
          return executeResources(cwd, params, scope?.allowedServers);
        case "resource_read":
          return executeResourceRead(
            cwd,
            threadId,
            params,
            signal,
            scope?.allowedServers,
          );
        case "prompts":
          return executePrompts(cwd, params, scope?.allowedServers);
        case "prompt_get":
          return executePromptGet(
            cwd,
            threadId,
            params,
            signal,
            scope?.allowedServers,
          );
        case "task_status":
          return executeTaskQuery(cwd, threadId, params, signal, "status");
        case "task_result":
          return executeTaskQuery(cwd, threadId, params, signal, "result");
        case "task_cancel":
          return executeTaskQuery(cwd, threadId, params, signal, "cancel");
        default:
          return textResult(`unknown action: ${String(params.action)}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 直接暴露（expose: "direct"）：服务器工具按 mcp__server__tool 声明给模型，
// 网关仍保留。仅主代理装配使用；子代理维持网关 + 作用域白名单。
// ---------------------------------------------------------------------------

/** 直接暴露工具总数上限：opt-in 之后仍要有界，防风声明把工具表撑爆 */
const DIRECT_TOOL_MAX = 32;
/** 模型侧工具名上限（provider 的硬约束，超出则跳过该工具） */
const DIRECT_TOOL_NAME_MAX = 64;
/** 直接工具 description 的字节上限：服务器描述可能很长，工具声明只留摘要 */
const DIRECT_TOOL_DESCRIPTION_MAX_BYTES = 1024;
/** 单个直接工具 schema 的序列化体积上限：异常巨大时只退回网关，不赌 provider 的容忍度 */
const DIRECT_TOOL_SCHEMA_MAX_BYTES = 16 * 1024;

function sanitizeToolNamePart(part: string): string {
  const sanitized = part.replace(/[^a-zA-Z0-9_]/g, "_").replace(/_+/g, "_");
  return sanitized.length > 0 ? sanitized : "unknown";
}

/** 模型侧全名：mcp__<server>__<tool>（与网关的 server__tool 全名区分开） */
function mcpDirectToolName(server: string, tool: string): string {
  return `${MCP_DIRECT_TOOL_PREFIX}${sanitizeToolNamePart(server)}__${sanitizeToolNamePart(tool)}`;
}

/** MCP inputSchema → 工具声明 parameters；非对象 schema 回退空对象 */
function directToolSchema(inputSchema: unknown): Record<string, unknown> {
  if (typeof inputSchema === "object" && inputSchema !== null && !Array.isArray(inputSchema)) {
    const schema = inputSchema as Record<string, unknown>;
    if (schema.type === "object" || typeof schema.properties === "object") {
      return schema;
    }
  }
  return { type: "object", properties: {} };
}

/** 体积闸门：超限/不可序列化的 schema 不声明为直接工具（网关仍可 search/call） */
function directSchemaFits(inputSchema: unknown): boolean {
  try {
    const raw = JSON.stringify(inputSchema);
    return raw === undefined || Buffer.byteLength(raw, "utf8") <= DIRECT_TOOL_SCHEMA_MAX_BYTES;
  } catch {
    return false;
  }
}

/** 一台 direct 服务器的可用工具（含 enabledTools 过滤，工作区层不生效） */
function directToolsOf(def: McpServerDef): McpToolMeta[] {
  const available = (mcpManager.getLiveTools(def) ?? getValidTools(def) ?? []).filter(
    isToolVisibleToModel,
  );
  const filterActive =
    def.layer !== "workspace" && Boolean(def.enabledTools?.length || def.disabledTools?.length);
  return filterActive ? available.filter((tool) => isToolEnabledBy(def, tool.name)) : available;
}

/**
 * 直接暴露工具的选取（装配与表面签名共用这一份）：去重、名字长度、总数上限
 * 的规则只写一遍——两处各写一份时，签名会比实际工具表多出被上限裁掉的条目，
 * 活会话将每次都被判定为「表面变了」而反复重建。
 */
function selectDirectTools(cwd: string): Array<{
  def: McpServerDef;
  tool: McpToolMeta;
  name: string;
}> {
  const { defs, enabledBy } = loadMcpServersSync(cwd);
  const selected: Array<{ def: McpServerDef; tool: McpToolMeta; name: string }> = [];
  const seen = new Set<string>();
  for (const def of defs) {
    if (enabledBy.get(def.name) !== true || def.expose !== "direct" || def.layer === "workspace") {
      continue;
    }
    for (const tool of directToolsOf(def)) {
      // 巨大/坏 schema 只影响「是否单独声明」，不影响网关可达性
      if (!directSchemaFits(tool.inputSchema)) continue;
      const name = mcpDirectToolName(def.name, tool.name);
      if (name.length > DIRECT_TOOL_NAME_MAX || seen.has(name)) continue;
      if (selected.length >= DIRECT_TOOL_MAX) return selected;
      seen.add(name);
      selected.push({ def, tool, name });
    }
  }
  return selected;
}

/**
 * 直接暴露工具的一等公民条目。缓存为空（首次会话、尚未连接）时返回空表——
 * 不为了"可能出现"的工具改工具表，前缀缓存优先。
 */
export function buildDirectMcpTools(
  cwd: string,
  threadId: string,
  getApprovalLevel?: () => ApprovalLevel,
  getReviewFacts?: () => ReviewSessionFacts,
): AgentTool[] {
  return selectDirectTools(cwd).map(({ def, tool, name }) =>
    directMcpAgentTool({ cwd, threadId, def, tool, name, getApprovalLevel, getReviewFacts }),
  );
}

/** 单条直连工具的 AgentTool 形状：装配与 pending 解析共用，避免两处漂移。 */
function directMcpAgentTool(input: {
  cwd: string;
  threadId: string;
  def: McpServerDef;
  tool: McpToolMeta;
  name: string;
  getApprovalLevel?: () => ApprovalLevel;
  getReviewFacts?: () => ReviewSessionFacts;
}): AgentTool {
  const { cwd, threadId, def, tool, name, getApprovalLevel, getReviewFacts } = input;
  const fullName = mcpToolFullName(def.name, tool.name);
  const description = truncateUtf8(
    `${tool.description?.trim() || `${def.name}: ${tool.name}`} (MCP server ${def.name})`,
    DIRECT_TOOL_DESCRIPTION_MAX_BYTES,
  );
  return {
    name,
    label: tool.name,
    description,
    parameters: directToolSchema(tool.inputSchema),
    execute: async (toolCallId, args, signal) =>
      callMcpToolByFullName({
        cwd,
        threadId,
        toolCallId,
        fullName,
        args:
          typeof args === "object" && args !== null && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {},
        signal,
        getApprovalLevel,
        getReviewFacts,
      }),
  };
}

/** pending 命名空间等待上限：与上游 codemode 的 1 分钟一致。 */
const PENDING_NAMESPACE_WAIT_MS = 60_000;
/** 缺工具文案里最多列出多少个工具名。 */
const PENDING_TOOL_LIST_MAX = 12;

function pendingServerName(namespace: string): string {
  if (!namespace.startsWith(MCP_DIRECT_TOOL_PREFIX)) {
    throw new Error(`"${namespace}" is not a direct MCP namespace.`);
  }
  return namespace.slice(MCP_DIRECT_TOOL_PREFIX.length);
}

/** 直接暴露、当前还没有任何工具缓存的服务器：脚本启动时它们可能是 pending 命名空间。 */
function pendingDirectDefs(cwd: string): McpServerDef[] {
  const { defs, enabledBy } = loadMcpServersSync(cwd);
  return defs.filter(
    (def) =>
      enabledBy.get(def.name) === true &&
      def.expose === "direct" &&
      def.layer !== "workspace" &&
      directToolsOf(def).length === 0,
  );
}

/**
 * run_code 启动时尚未装配任何直连工具的命名空间（`mcp__<server>`）。
 * 工具表保持快照不变（前缀缓存优先），脚本对这些命名空间的调用走 executePending。
 */
export function pendingDirectMcpNamespaces(cwd: string): string[] {
  return pendingDirectDefs(cwd)
    .map((def) => `${MCP_DIRECT_TOOL_PREFIX}${def.name}`)
    .sort();
}

/** 已连上的直连命名空间当前工具声明；未连上返回 null（发现目录据此显示 connecting）。 */
export function liveDirectMcpNamespaceTools(input: {
  cwd: string;
  namespace: string;
}): Array<{ name: string; description?: string; inputSchema: CodemodeJsonSchema }> | null {
  const server = pendingServerName(input.namespace);
  const { defs, enabledBy } = loadMcpServersSync(input.cwd);
  const def = defs.find((candidate) => candidate.name === server);
  if (!def || enabledBy.get(def.name) !== true || def.expose !== "direct") return null;
  const tools = mcpManager.getLiveTools(def);
  if (!tools) return null;
  return tools
    .filter(isToolVisibleToModel)
    .map((tool) => ({
      name: mcpDirectToolName(def.name, tool.name),
      description: tool.description,
      inputSchema: tool.inputSchema as CodemodeJsonSchema,
    }));
}

function waitForPending<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  label: string,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new Error("Operation aborted"));
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void) => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = () => finish(() => reject(new Error("Operation aborted")));
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(
      () => finish(() => reject(new Error(`${label} is still connecting after a minute`))),
      PENDING_NAMESPACE_WAIT_MS,
    );
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

/** 等待一个 pending 直连命名空间完成握手（带 abort 与一分钟上限）。 */
export async function connectDirectMcpNamespace(input: {
  cwd: string;
  namespace: string;
  signal?: AbortSignal;
}): Promise<void> {
  const server = pendingServerName(input.namespace);
  const def = await findServerDef(input.cwd, server);
  if (!def) {
    throw new Error(
      `MCP server "${server}" is disabled or unconfigured. Ask the user to check Settings → MCP.`,
    );
  }
  if (def.expose !== "direct") {
    throw new Error(`MCP server "${server}" does not expose direct tools.`);
  }
  await waitForPending(mcpManager.ensureConnected(def), input.signal, `MCP server "${server}"`);
}

/**
 * 解析 pending 命名空间里的一次调用：等握手 → 在服务器当前工具里按名字匹配
 * （大小写/标点归一，与 codemode prelude 同口径）→ 返回可直接执行的直连工具。
 */
export async function resolvePendingDirectMcpTool(input: {
  cwd: string;
  namespace: string;
  name: string;
  threadId: string;
  signal?: AbortSignal;
  getApprovalLevel?: () => ApprovalLevel;
  getReviewFacts?: () => ReviewSessionFacts;
}): Promise<AgentTool> {
  const server = pendingServerName(input.namespace);
  const def = await findServerDef(input.cwd, server);
  if (!def) {
    throw new Error(
      `MCP server "${server}" is disabled or unconfigured. Ask the user to check Settings → MCP.`,
    );
  }
  if (def.expose !== "direct") {
    throw new Error(`MCP server "${server}" does not expose direct tools.`);
  }
  await waitForPending(mcpManager.ensureConnected(def), input.signal, `MCP server "${server}"`);
  const tools = (mcpManager.getLiveTools(def) ?? getValidTools(def) ?? []).filter(
    isToolVisibleToModel,
  );
  const candidates = tools.map((tool) => ({
    name: mcpDirectToolName(def.name, tool.name),
    tool,
  }));
  const found = findToolNamed(candidates, input.name);
  if (!found) {
    const listed = candidates.slice(0, PENDING_TOOL_LIST_MAX).map((candidate) => candidate.name);
    const suffix = candidates.length > listed.length ? ", ..." : "";
    throw new Error(
      `Tool "${input.name}" is not available: MCP server "${server}" has no such tool.` +
        (listed.length > 0 ? ` Its tools: ${listed.join(", ")}${suffix}.` : " It exposes no tools."),
    );
  }
  return directMcpAgentTool({
    cwd: input.cwd,
    threadId: input.threadId,
    def,
    tool: found.tool,
    name: found.name,
    getApprovalLevel: input.getApprovalLevel,
    getReviewFacts: input.getReviewFacts,
  });
}

/**
 * 当前 MCP 表面签名：网关是否存在 + 直接工具全名排序列表（与装配同一份选取）。
 * 活会话工具表只在签名变化时重建（配置/启停），连接后新增工具不自动重建。
 */
export function mcpToolSurfaceSignature(cwd: string): string {
  const { defs, enabledBy } = loadMcpServersSync(cwd);
  const gateway = defs.some((def) => enabledBy.get(def.name) === true) ? 1 : 0;
  const direct = selectDirectTools(cwd)
    .map((item) => item.name)
    .sort();
  return `${gateway}|${direct.join(",")}`;
}

/** 已装配工具表对应的表面签名（与 mcpToolSurfaceSignature 同一口径） */
export function mcpSurfaceSignatureOfTools(tools: readonly { name: string }[]): string {
  const gateway = tools.some((tool) => tool.name === "mcp") ? 1 : 0;
  const direct = tools
    .map((tool) => tool.name)
    .filter((name) => name.startsWith(MCP_DIRECT_TOOL_PREFIX))
    .sort();
  return `${gateway}|${direct.join(",")}`;
}

/**
 * search 结果格式化（纯函数，测试可直接喂 ToolIndexEntry）。
 *
 * 每条命中：`server__tool — description` + `  params: ...`；前 N 条复杂 schema
 * （见 needsRawSchema）在预算内附原始 JSON，模型据此可直接 call。
 * 总字节预算放不下的尾部命中整条省略，末尾报剩余数量。
 */
export function formatSearchResults(
  hits: ReadonlyArray<{ entry: ToolIndexEntry; score: number }>,
  budgetBytes: number = SEARCH_OUTPUT_MAX_BYTES,
): { text: string; omitted: number } {
  const blocks: string[] = [];
  let used = 0;
  let included = 0;
  for (const [index, { entry }] of hits.entries()) {
    const fullName = mcpToolFullName(entry.server, entry.tool.name);
    const description = entry.tool.description?.trim();
    const block: string[] = [
      description
        ? `${fullName} — ${truncateUtf8(description, SEARCH_DESCRIPTION_MAX_BYTES)}`
        : fullName,
    ];
    const summary = summarizeInputSchema(entry.tool.inputSchema);
    const params = truncateUtf8(summary, SEARCH_PARAMS_MAX_BYTES);
    block.push(`  params: ${params}${params.length < summary.length ? "…" : ""}`);
    if (index < SEARCH_RAW_SCHEMA_TOP_N && needsRawSchema(entry.tool.inputSchema, summary)) {
      try {
        const raw = JSON.stringify(entry.tool.inputSchema);
        if (raw && Buffer.byteLength(raw, "utf8") <= SEARCH_RAW_SCHEMA_MAX_BYTES) {
          block.push(`  schema: ${raw}`);
        }
      } catch {
        // 循环引用等异常 schema：跳过原文，摘要仍可用
      }
    }
    const text = block.join("\n");
    const bytes = Buffer.byteLength(text, "utf8") + (blocks.length > 0 ? 1 : 0);
    if (used + bytes > budgetBytes) break;
    blocks.push(text);
    used += bytes;
    included += 1;
  }
  const omitted = hits.length - included;
  const body = blocks.join("\n");
  const trailer = `… (+${omitted} more matches; narrow the query or raise limit)`;
  return {
    text: omitted > 0 ? (body ? `${body}\n${trailer}` : trailer) : body,
    omitted,
  };
}

const SEARCH_WAIT_DEFAULT_MS = 1_500;
const SEARCH_WAIT_MAX_MS = 10_000;

function searchWaitMs(): number {
  const raw = Number(process.env.PI_MCP_SEARCH_WAIT_MS);
  if (!Number.isFinite(raw) || raw < 0) return SEARCH_WAIT_DEFAULT_MS;
  return Math.min(Math.trunc(raw), SEARCH_WAIT_MAX_MS);
}

type PendingMcpServer = {
  name: string;
  state: McpServerState;
  needsAuth?: boolean;
};

/** 待连接/待授权服务器（无 live 连接且无有效缓存、或退避中/需要授权） */
async function collectPendingServers(
  cwd: string,
  allowedServers?: readonly string[],
): Promise<PendingMcpServer[]> {
  const { defs, enabledBy } = await loadMcpServers(cwd);
  const allowed = allowedServers?.length ? new Set(allowedServers) : undefined;
  const out: PendingMcpServer[] = [];
  for (const def of defs) {
    if (enabledBy.get(def.name) !== true || def.manifestDisabled) continue;
    if (allowed && !allowed.has(def.name)) continue;
    const status = mcpManager.statusFor(def);
    const hasTools = Boolean(
      mcpManager.getLiveTools(def)?.length || getValidTools(def)?.length,
    );
    if (hasTools) continue;
    if (status.state === "ready") continue;
    if (status.state === "idle" && !status.needsAuth) {
      // 尚无缓存也未连接：待预热/连接
    }
    out.push({
      name: def.name,
      state: status.state,
      ...(status.needsAuth ? { needsAuth: true } : {}),
    });
  }
  return out;
}

function pendingServersNote(pending: readonly PendingMcpServer[]): string {
  if (pending.length === 0) return "";
  const names = pending
    .map(
      (server) =>
        `${server.name} (${server.state}${server.needsAuth ? ", needs auth" : ""})`,
    )
    .join(", ");
  return `Pending MCP servers: ${names}. Retry search later or call mcp({ action: "wait" }).`;
}

/** search 未命中时的出口提示：直选语法与换词方向 */
const SEARCH_MISS_HINT =
  'Try a shorter keyword, or select:<server__tool> to load one tool by name (comma-separate several).';
const SELECT_PREFIX = /^select:(.+)$/i;
const READY_SERVERS_SHOWN = 6;
const READY_SERVER_TOOL_SAMPLES = 4;
/** 重名时每组列几个候选全名、最多点几组（一条 select 可能列出几十个名字） */
const SELECT_AMBIGUOUS_CANDIDATES = 4;
const SELECT_AMBIGUOUS_SHOWN = 5;
/** 查询里点名了待连接服务器时的一次性等待上限（不循环，不叠加到普通查询） */
const NAMED_PENDING_WAIT_MS = 3_000;

/** 已连接服务器概览：搜索未命中时告诉模型手上有哪些落点，
 *  否则它只能先 mcp({action:"status"}) 再重试（旧版就是这样多跑两趟的）。 */
function readyServersNote(index: readonly ToolIndexEntry[]): string {
  if (index.length === 0) return "";
  const tools = new Map<string, string[]>();
  for (const entry of index) {
    const list = tools.get(entry.server) ?? [];
    list.push(entry.tool.name);
    tools.set(entry.server, list);
  }
  const servers = [...tools.entries()].slice(0, READY_SERVERS_SHOWN);
  const parts = servers.map(([name, names]) => {
    const sample = names.slice(0, READY_SERVER_TOOL_SAMPLES).join(", ");
    const rest =
      names.length > READY_SERVER_TOOL_SAMPLES
        ? `, +${names.length - READY_SERVER_TOOL_SAMPLES}`
        : "";
    return `${name} (${names.length} tools: ${sample}${rest})`;
  });
  const more =
    tools.size > servers.length ? `, +${tools.size - servers.length} more servers` : "";
  return `Ready servers: ${parts.join("; ")}${more}.`;
}

/** 结构化版 ready 清单（与 readyServersNote 同源，供 run_code 编排） */
function readyServerDetails(
  index: readonly ToolIndexEntry[],
): Array<{ name: string; toolCount: number }> {
  const counts = new Map<string, number>();
  for (const entry of index) counts.set(entry.server, (counts.get(entry.server) ?? 0) + 1);
  return [...counts].map(([name, toolCount]) => ({ name, toolCount }));
}

/** 重名说明：名字确实存在、只是不唯一，要给出可选全名——与「没找到」分开说，
 *  否则模型只会换词重搜，而不是改用全名。 */
function ambiguousSelectNote(
  rows: ReadonlyArray<{ name: string; candidates: string[] }>,
): string {
  if (rows.length === 0) return "";
  const shown = rows.slice(0, SELECT_AMBIGUOUS_SHOWN);
  const detail = shown
    .map((row) => `${row.name} (${row.candidates.join(", ")})`)
    .join("; ");
  const more = rows.length > shown.length ? `; +${rows.length - shown.length} more` : "";
  return `Ambiguous name: ${detail}${more}. Use the full <server>__<tool> name.`;
}

/** `select:` 直选：全名优先，其次裸工具名（必须唯一）。落空分三种：
 *  命中 / 没找到（missing）/ 存在但重名（ambiguous）。 */
function resolveSelectHits(
  index: readonly ToolIndexEntry[],
  raw: string,
): {
  hits: Array<{ entry: ToolIndexEntry; score: number }>;
  missing: string[];
  ambiguous: Array<{ name: string; candidates: string[] }>;
} {
  const serverNames = [...new Set(index.map((entry) => entry.server))];
  const hits: Array<{ entry: ToolIndexEntry; score: number }> = [];
  const missing: string[] = [];
  const ambiguous: Array<{ name: string; candidates: string[] }> = [];
  const seen = new Set<ToolIndexEntry>();
  // 半角/全角逗号都认：中文输入法下模型很容易写出「，」
  for (const name of raw.split(/[,\uFF0C]/u).map((value) => value.trim()).filter(Boolean)) {
    // 模型有时直接回写暴露名 `mcp__server__tool`：先脱掉前缀再按全名解析
    const cleaned = name.replace(/^mcp__/i, "");
    const parsed = parseMcpToolFullName(cleaned, serverNames);
    const wanted = parsed
      ? mcpToolFullName(parsed.server, parsed.tool).toLowerCase()
      : cleaned.toLowerCase();
    const exact = index.find(
      (entry) => mcpToolFullName(entry.server, entry.tool.name).toLowerCase() === wanted,
    );
    const bare = exact
      ? []
      : index.filter((entry) => entry.tool.name.toLowerCase() === cleaned.toLowerCase());
    const entry = exact ?? (bare.length === 1 ? bare[0] : undefined);
    if (!entry) {
      if (bare.length > 1) {
        ambiguous.push({
          name,
          candidates: bare
            .slice(0, SELECT_AMBIGUOUS_CANDIDATES)
            .map((row) => mcpToolFullName(row.server, row.tool.name)),
        });
      } else {
        missing.push(name);
      }
      continue;
    }
    if (seen.has(entry)) continue;
    seen.add(entry);
    // 直选按用户给出的顺序返回：分数只用作排序键，不跨查询比较
    hits.push({ entry, score: 1000 - hits.length });
  }
  return { hits, missing, ambiguous };
}

/** 有界等待一批服务器连上（不抛错）；wait 与 search 的点名等待共用 */
async function waitForConnections(
  defs: readonly McpServerDef[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const waits: Promise<unknown>[] = [];
  for (const def of defs) {
    const status = mcpManager.statusFor(def);
    if (status.state === "ready" || status.state === "backoff") continue;
    if (status.state === "idle" && getValidTools(def)?.length) continue;
    waits.push(mcpManager.ensureConnected(def).catch(() => undefined));
  }
  if (waits.length === 0 || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => finish();
    if (signal?.aborted) {
      finish();
      return;
    }
    timer = setTimeout(finish, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    void Promise.allSettled(waits).then(finish);
  });
}

/** 查询里点名了待连接服务器（dbx 正在连接）：等一次再重查，
 *  否则模型只能走「改词重试」或先 status 再回来（ZCode ToolSearch 同构）。
 *
 *  判定故意收紧到「命名空间写法」：`mcp__dbx__…` / `dbx__…` / `dbx.…`。
 *  只看 `\bdbx\b` 会被普通英文词误伤（内置服务器就叫 plan / phone / wiki），
 *  一句 "plan the migration" 就要白等 3 秒。 */
export function namesServer(query: string, serverName: string): boolean {
  const escaped = serverName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\bmcp__${escaped}__|\\b${escaped}(?:__|\\.)`, "i").test(query);
}

async function waitForNamedPendingServers(
  cwd: string,
  query: string,
  pending: readonly PendingMcpServer[],
  allowedServers?: readonly string[],
): Promise<boolean> {
  if (pending.length === 0) return false;
  const named = new Set(
    pending
      .filter((server) => namesServer(query, server.name))
      .map((server) => server.name),
  );
  if (named.size === 0) return false;
  const allowed = allowedServers?.length ? new Set(allowedServers) : undefined;
  const { defs, enabledBy } = await loadMcpServers(cwd);
  const targets = defs.filter(
    (def) =>
      named.has(def.name) &&
      enabledBy.get(def.name) === true &&
      !def.manifestDisabled &&
      (!allowed || allowed.has(def.name)),
  );
  if (targets.length === 0) return false;
  await waitForConnections(targets, NAMED_PENDING_WAIT_MS);
  return true;
}

async function executeSearch(
  cwd: string,
  params: { query?: string; limit?: number },
  allowedServers?: readonly string[],
) {
  const query = String(params.query ?? "").trim();
  if (!query) {
    return textResult("query is required for search");
  }
  let index = await buildToolIndex(cwd, allowedServers);
  // 任意启用 lazy 服务器（不限插件层）在「无缓存且未连接」时首次可搜为空：
  // 这里做一次有界后台预热（并发 2、最多 8 台）并有界等待（默认 1.5s）。
  if (index.length === 0) {
    const allowed = allowedServers?.length ? new Set(allowedServers) : undefined;
    const { defs, enabledBy } = loadMcpServersSync(cwd);
    const warmable = defs.filter(
      (def) =>
        enabledBy.get(def.name) === true &&
        !def.manifestDisabled &&
        (!allowed || allowed.has(def.name)) &&
        mcpManager.statusFor(def).state === "idle" &&
        !mcpManager.getLiveTools(def) &&
        !getValidTools(def),
    );
    if (warmable.length > 0) {
      mcpManager.warmMissingCatalog(warmable, { concurrency: 2, maxServers: 8 });
      const deadline = Date.now() + searchWaitMs();
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        index = await buildToolIndex(cwd, allowedServers);
        if (index.length > 0) break;
      }
    }
  }
  let pending = await collectPendingServers(cwd, allowedServers);
  // 查询里点了待连接服务器（如 dbx 正在连接）：有界等一次再重查。
  // 不加这段时模型只能改词重试或先 status 再回来。
  if (await waitForNamedPendingServers(cwd, query, pending, allowedServers)) {
    index = await buildToolIndex(cwd, allowedServers);
    pending = await collectPendingServers(cwd, allowedServers);
  }
  const pendingNote = pendingServersNote(pending);
  const pendingDetails = pending.map((server) => ({
    name: server.name,
    state: server.state,
    ...(server.needsAuth ? { needsAuth: true } : {}),
  }));
  if (index.length === 0) {
    const baseMessage = allowedServers?.length
      ? `No tools available on the MCP servers this agent may use (${allowedServers.join(", ")}). They may be disabled, unconfigured, or not yet connected.`
      : "No MCP tools available. Servers may be disabled, unconfigured, or not yet connected.";
    return textResult(
      pendingNote ? `${baseMessage} ${pendingNote}` : baseMessage,
      { total: 0, ...(pending.length ? { pendingServers: pendingDetails } : {}) },
      {
        query,
        total: 0,
        matched: 0,
        hits: [],
        ...(pending.length ? { pendingServers: pendingDetails } : {}),
      },
    );
  }
  const limit = Math.min(
    Math.max(Math.trunc(Number(params.limit ?? SEARCH_LIMIT_DEFAULT)) || SEARCH_LIMIT_DEFAULT, 1),
    SEARCH_LIMIT_MAX,
  );
  const selectMatch = SELECT_PREFIX.exec(query);
  const selected = selectMatch ? resolveSelectHits(index, selectMatch[1]!.trim()) : null;
  const scored = selected
    ? selected.hits
    : index
        .map((entry) => ({ entry, score: scoreToolEntry(entry, query) }))
        .filter((x): x is { entry: ToolIndexEntry; score: number } => x.score !== null)
        .sort(
          (a, b) =>
            b.score - a.score ||
            a.entry.server.localeCompare(b.entry.server) ||
            a.entry.tool.name.localeCompare(b.entry.tool.name),
        )
        .slice(0, limit);
  const missing = selected?.missing ?? [];
  const ambiguous = selected?.ambiguous ?? [];
  if (scored.length === 0) {
    // 未命中不是句号：带上「已连接服务器」清单 + 直选语法，
    // 否则模型只能先 status 再重试（现场就是这样多跑两趟的）。
    // ready 清单只在落空时才用，别在成功路径上白建一遍 Map。
    const readyNote = readyServersNote(index);
    const readyDetails = readyServerDetails(index);
    const head = selected
      ? [
          missing.length
            ? `No MCP tool matched ${missing.map((name) => `"${name}"`).join(", ")}.`
            : "",
          ambiguousSelectNote(ambiguous),
        ]
          .filter(Boolean)
          .join(" ")
      : `No MCP tools match "${query}".`;
    const text = [head, readyNote, SEARCH_MISS_HINT, pendingNote].filter(Boolean).join("\n\n");
    return textResult(
      text,
      {
        total: index.length,
        readyServers: readyDetails,
        ...(pending.length ? { pendingServers: pendingDetails } : {}),
      },
      {
        query,
        total: index.length,
        matched: 0,
        hits: [],
        readyServers: readyDetails,
        ...(pending.length ? { pendingServers: pendingDetails } : {}),
      },
    );
  }
  const formatted = formatSearchResults(scored);
  const trailer = [
    missing.length
      ? `Not found by name: ${missing.join(", ")}. Search a keyword or use the full <server>__<tool> name.`
      : "",
    ambiguousSelectNote(ambiguous),
    pendingNote,
  ]
    .filter(Boolean)
    .join("\n\n");
  return textResult(
    trailer ? `${formatted.text}\n\n${trailer}` : formatted.text,
    {
      total: index.length,
      matched: scored.length,
      names: scored.map(({ entry }) => mcpToolFullName(entry.server, entry.tool.name)),
      ...(pending.length ? { pendingServers: pendingDetails } : {}),
    },
    {
      query,
      total: index.length,
      matched: scored.length,
      // 结构化命中给 run_code 脚本用：文本结果只回模型，脚本拿 data 才能继续编排。
      hits: scored.map(({ entry, score }) => ({
        server: entry.server,
        tool: entry.tool.name,
        name: mcpToolFullName(entry.server, entry.tool.name),
        ...(entry.tool.description
          ? { description: truncateUtf8(entry.tool.description, SEARCH_DESCRIPTION_MAX_BYTES) }
          : {}),
        score,
      })),
      ...(pending.length ? { pendingServers: pendingDetails } : {}),
    },
  );
}

/** mcp({action:"wait"})：有界等待目标服务器连接完成，超时返回当前状态 */
async function executeWait(
  cwd: string,
  params: { server?: string; timeoutMs?: number },
  allowedServers?: readonly string[],
  signal?: AbortSignal,
) {
  const requested =
    typeof params.server === "string" ? params.server.trim() : "";
  const rawTimeout = Number(params.timeoutMs ?? 10_000);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(Math.max(Math.trunc(rawTimeout), 500), 30_000)
    : 10_000;
  const { defs, enabledBy } = await loadMcpServers(cwd);
  const allowed = allowedServers?.length ? new Set(allowedServers) : undefined;
  const scoped = defs.filter(
    (def) =>
      enabledBy.get(def.name) === true &&
      !def.manifestDisabled &&
      (!allowed || allowed.has(def.name)),
  );
  const targets = requested
    ? scoped.filter((def) => def.name === requested)
    : scoped;
  if (requested && targets.length === 0) {
    return errorResult(
      `Unknown or disabled MCP server "${requested}"${allowed ? " in this scope" : ""}.`,
    );
  }
  if (targets.length === 0) {
    return textResult("No MCP servers configured or enabled.", { servers: 0 }, { servers: [] });
  }
  await waitForConnections(targets, timeoutMs, signal);
  const lines: string[] = [];
  const serverRows: Array<Record<string, unknown>> = [];
  for (const def of targets) {
    const status = mcpManager.statusFor(def);
    const flags = [
      status.needsAuth ? "needs auth" : "",
      status.oauthAuthorized ? "oauth authorized" : "",
    ].filter(Boolean);
    lines.push(
      `${def.name}: ${status.state}${status.toolCount ? ` (${status.toolCount} tools)` : ""}` +
        `${flags.length ? ` (${flags.join(", ")})` : ""}` +
        `${status.message ? ` — ${status.message}` : ""}`,
    );
    serverRows.push({
      name: def.name,
      state: status.state,
      ...(status.toolCount ? { tools: status.toolCount } : {}),
      ...(status.needsAuth ? { needsAuth: true } : {}),
      ...(status.oauthAuthorized ? { oauthAuthorized: true } : {}),
      ...(status.message ? { message: status.message } : {}),
    });
  }
  return textResult(
    lines.join("\n"),
    { servers: targets.length },
    { servers: serverRows },
  );
}

async function executeDescribe(
  cwd: string,
  params: { tool?: string },
  allowedServers?: readonly string[],
) {
  const fullName = String(params.tool ?? "").trim();
  if (!fullName) return textResult("tool is required for describe (full name `server__tool`)");
  const index = await buildToolIndex(cwd, allowedServers);
  const serverNames = [...new Set(index.map((entry) => entry.server))];
  const parsed = parseMcpToolFullName(fullName, serverNames);
  const normalized = parsed ? mcpToolFullName(parsed.server, parsed.tool) : fullName;
  const hit = index.find(
    (entry) => mcpToolFullName(entry.server, entry.tool.name) === normalized,
  );
  if (!hit) {
    return textResult(
      `Unknown MCP tool "${fullName}". Use mcp({ action: "search" }) to list available tools.`,
      undefined,
      { found: false, name: fullName },
    );
  }
  return textResult(
    [
      fullName,
      hit.tool.description ?? "(no description)",
      hit.tool.inputSchema
        ? `Parameters (JSON Schema):\n${JSON.stringify(hit.tool.inputSchema, null, 2)}`
        : "Parameters: (none declared)",
    ].join("\n"),
    { server: hit.server, tool: hit.tool.name },
    {
      found: true,
      server: hit.server,
      tool: hit.tool.name,
      name: normalized,
      ...(hit.tool.description ? { description: hit.tool.description } : {}),
      ...(hit.tool.inputSchema ? { inputSchema: hit.tool.inputSchema } : {}),
    },
  );
}

// ---------------------------------------------------------------------------
// resources / prompts（M1.2）
// ---------------------------------------------------------------------------

type CapabilityParams = { query?: string; server?: string; limit?: number };

function capabilityLimit(value: unknown): number {
  const raw = Number(value ?? CAPABILITY_LIMIT_DEFAULT);
  const n = Number.isFinite(raw) ? Math.trunc(raw) : CAPABILITY_LIMIT_DEFAULT;
  return Math.min(Math.max(n, 1), CAPABILITY_LIMIT_MAX);
}

/** 展示/审计里的 URI 去掉 query/hash（可能带签名 token），并限长 */
function displayUri(uri: string): string {
  return (uri.split(/[?#]/, 1)[0] ?? uri).slice(0, 500);
}

function matchesQuery(query: string, fields: ReadonlyArray<string | undefined>): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return fields.some((field) => field?.toLowerCase().includes(q));
}

async function scopedServers(
  cwd: string,
  allowedServers?: readonly string[],
): Promise<McpServerDef[]> {
  const defs = await activeMcpServers(cwd);
  if (!allowedServers?.length) return defs;
  const allowed = new Set(allowedServers);
  return defs.filter((def) => allowed.has(def.name));
}

/**
 * resource_read / prompt_get 的服务器解析：显式 server 必须存在且在作用域内；
 * 省略时只有一台候选才自动选中（避免把“读哪个服务器的资源”猜错）。
 */
async function resolveCapabilityServer(
  cwd: string,
  requested: string | undefined,
  allowedServers?: readonly string[],
): Promise<{ def: McpServerDef } | { error: string }> {
  const name = requested?.trim();
  const defs = await scopedServers(cwd, allowedServers);
  if (name) {
    if (allowedServers?.length && !allowedServers.includes(name)) {
      const usable = allowedServers.join(", ");
      return {
        error: `You are not allowed to use the MCP server "${name}". This agent may only use: ${usable}.`,
      };
    }
    const def = defs.find((d) => d.name === name);
    if (!def) {
      return {
        error: `MCP server "${name}" is disabled or unconfigured. Ask the user to check Settings → MCP.`,
      };
    }
    return { def };
  }
  if (defs.length === 1) return { def: defs[0]! };
  if (defs.length === 0) {
    return {
      error:
        "No MCP servers are enabled. Ask the user to check Settings → MCP, or pass no server after enabling one.",
    };
  }
  return {
    error: `server is required (enabled: ${defs.map((d) => d.name).join(", ")})`,
  };
}

/** 实时元数据优先，其次磁盘缓存；显式单服务器请求可以懒连接补齐 */
async function capabilityMeta(
  def: McpServerDef,
  ensureConnected: boolean,
): Promise<McpServerMeta | null> {
  const live = mcpManager.getLiveServerMeta(def);
  if (live) return live;
  const cached = getValidServerMeta(def);
  if (cached) return cached;
  if (!ensureConnected) return null;
  await mcpManager.ensureConnected(def);
  return mcpManager.getLiveServerMeta(def);
}

async function executeResources(
  cwd: string,
  params: CapabilityParams,
  allowedServers?: readonly string[],
) {
  const limit = capabilityLimit(params.limit);
  const query = String(params.query ?? "").trim();
  const requested = params.server?.trim();
  let defs = await scopedServers(cwd, allowedServers);

  if (requested) {
    const resolved = await resolveCapabilityServer(cwd, requested, allowedServers);
    if ("error" in resolved) return textResult(resolved.error);
    defs = [resolved.def];
  }
  if (defs.length === 0) {
    return textResult(
      "No MCP servers are enabled. Ask the user to check Settings → MCP.",
      { total: 0 },
    );
  }

  const lines: string[] = [];
  const pending: string[] = [];
  let total = 0;
  let shown = 0;
  for (const def of defs) {
    const meta = await capabilityMeta(def, Boolean(requested));
    if (!meta || !meta.capabilities.resources) {
      if (!meta) pending.push(def.name);
      continue;
    }
    for (const resource of meta.resources) {
      if (!matchesQuery(query, [resource.name, resource.title, resource.description, resource.uri])) {
        continue;
      }
      total += 1;
      if (shown >= limit) continue;
      lines.push(
        `${def.name}: ${resource.title || resource.name} — ${displayUri(resource.uri)}` +
          `${resource.mimeType ? ` (${resource.mimeType})` : ""}` +
          `${resource.description ? `\n  ${resource.description}` : ""}`,
      );
      shown += 1;
    }
    for (const template of meta.resourceTemplates) {
      if (
        !matchesQuery(query, [
          template.name,
          template.title,
          template.description,
          template.uriTemplate,
        ])
      ) {
        continue;
      }
      total += 1;
      if (shown >= limit) continue;
      lines.push(
        `${def.name}: [template] ${template.title || template.name} — ${displayUri(template.uriTemplate)}` +
          `${template.mimeType ? ` (${template.mimeType})` : ""}` +
          `${template.description ? `\n  ${template.description}` : ""}`,
      );
      shown += 1;
    }
  }

  if (lines.length === 0) {
    const hint = pending.length
      ? ` Not connected/cached yet: ${pending.join(", ")}. Call mcp({ action: "resources", server: "<name>" }) to connect one.`
      : "";
    return textResult(
      query
        ? `No MCP resources match "${query}".${hint}`
        : `No MCP resources available.${hint}`,
      { total: 0, pending },
    );
  }
  return textResult(
    [
      ...lines,
      total > shown ? `\n[还有 ${total - shown} 项未显示；用 query/limit 缩小范围]` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    { total, shown, servers: defs.map((d) => d.name) },
  );
}

async function executeResourceRead(
  cwd: string,
  threadId: string,
  params: { server?: string; uri?: string },
  signal: AbortSignal | undefined,
  allowedServers?: readonly string[],
) {
  const uri = String(params.uri ?? "").trim();
  if (!uri) {
    return errorResult(
      'uri is required for resource_read. Use mcp({ action: "resources" }) to list URIs.',
    );
  }
  const resolved = await resolveCapabilityServer(cwd, params.server, allowedServers);
  if ("error" in resolved) return errorResult(resolved.error);
  const def = resolved.def;
  try {
    const meta = await capabilityMeta(def, true);
    if (!meta?.capabilities.resources) {
      return errorResult(`MCP server "${def.name}" does not declare resources.`, {
        server: def.name,
        uri: displayUri(uri),
        isError: true,
      });
    }
    const sessionId = sessionForThread(threadId);
    const raw = await mcpManager.readResource(def, uri, signal, {
      threadId,
      ...(sessionId ? { sessionId } : {}),
    });
    const { text, images } = splitResourceContents(raw);
    const content: Array<
      { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
    > = [];
    if (text.trim() || images.length === 0) {
      content.push({ type: "text", text: text || "(empty resource)" });
    }
    for (const image of images) content.push({ type: "image", ...image });
    return {
      content,
      details: {
        server: def.name,
        uri: displayUri(uri),
        contents: Array.isArray((raw as { contents?: unknown[] })?.contents)
          ? (raw as { contents: unknown[] }).contents.length
          : 0,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logErr(`mcp resource ${def.name} ${displayUri(uri)}:`, message);
    return errorResult(`MCP resource read failed: ${message}`, {
      server: def.name,
      uri: displayUri(uri),
      isError: true,
    });
  }
}

async function executePrompts(
  cwd: string,
  params: CapabilityParams,
  allowedServers?: readonly string[],
) {
  const limit = capabilityLimit(params.limit);
  const query = String(params.query ?? "").trim();
  const requested = params.server?.trim();
  let defs = await scopedServers(cwd, allowedServers);

  if (requested) {
    const resolved = await resolveCapabilityServer(cwd, requested, allowedServers);
    if ("error" in resolved) return textResult(resolved.error);
    defs = [resolved.def];
  }
  if (defs.length === 0) {
    return textResult(
      "No MCP servers are enabled. Ask the user to check Settings → MCP.",
      { total: 0 },
    );
  }

  const lines: string[] = [];
  const pending: string[] = [];
  let total = 0;
  let shown = 0;
  for (const def of defs) {
    const meta = await capabilityMeta(def, Boolean(requested));
    if (!meta || !meta.capabilities.prompts) {
      if (!meta) pending.push(def.name);
      continue;
    }
    for (const prompt of meta.prompts) {
      if (!matchesQuery(query, [prompt.name, prompt.title, prompt.description])) continue;
      total += 1;
      if (shown >= limit) continue;
      const args = (prompt.arguments ?? [])
        .map((arg) => `${arg.name}${arg.required ? "*" : ""}`)
        .join(", ");
      lines.push(
        `${def.name}: ${prompt.title || prompt.name}` +
          `${args ? ` (${args})` : ""}` +
          `${prompt.description ? `\n  ${prompt.description}` : ""}`,
      );
      shown += 1;
    }
  }

  if (lines.length === 0) {
    const hint = pending.length
      ? ` Not connected/cached yet: ${pending.join(", ")}. Call mcp({ action: "prompts", server: "<name>" }) to connect one.`
      : "";
    return textResult(
      query ? `No MCP prompts match "${query}".${hint}` : `No MCP prompts available.${hint}`,
      { total: 0, pending },
    );
  }
  return textResult(
    [
      ...lines,
      total > shown ? `\n[还有 ${total - shown} 项未显示；用 query/limit 缩小范围]` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    { total, shown, servers: defs.map((d) => d.name) },
  );
}

function parsePromptArgs(
  raw: string | undefined,
): { ok: true; args: Record<string, string> } | { ok: false; error: string } {
  if (raw === undefined || raw.trim() === "") return { ok: true, args: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      error: `args is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'args must be a JSON object string, e.g. \'{"topic":"MCP"}\'' };
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === "string") out[key] = value;
    else if (typeof value === "number" || typeof value === "boolean") out[key] = String(value);
    else {
      return { ok: false, error: `args.${key} must be a string, number or boolean` };
    }
  }
  return { ok: true, args: out };
}

/**
 * task_status / task_result / task_cancel：对 pending task 的后续操作。
 * taskId 必须是本 thread 之前发起的（台账校验），防止跨 thread 干扰。
 */
async function executeTaskQuery(
  cwd: string,
  threadId: string,
  params: { server?: string; taskId?: string },
  signal: AbortSignal | undefined,
  op: "status" | "result" | "cancel",
) {
  const taskId = String(params.taskId ?? "").trim();
  if (!taskId) {
    return errorResult(
      `taskId is required for task_${op}. Use the taskId from a pending task call result.`,
    );
  }
  const resolved = await resolveCapabilityServer(cwd, params.server, undefined);
  if ("error" in resolved) return errorResult(resolved.error);
  const def = resolved.def;
  const record = getMcpTask(def.name, taskId);
  if (!record || record.threadId !== threadId) {
    return errorResult(
      `Unknown MCP task "${taskId}" for this conversation` +
        (record ? " (it belongs to another conversation)." : "."),
      { server: def.name, taskId, isError: true },
    );
  }
  try {
    if (op === "status") {
      const status = await mcpManager.taskStatus(def, taskId, signal);
      if (!status.ok) {
        return errorResult(`MCP task status failed: ${status.message}`, {
          server: def.name,
          taskId,
          isError: true,
        });
      }
      const lines = [
        `Task ${taskId} (${record.tool}): ${status.task.status}`,
        status.task.statusMessage ? `statusMessage: ${status.task.statusMessage}` : "",
        status.task.status === "completed"
          ? 'Fetch the result with mcp({ action: "task_result", server: "' + def.name + '", taskId: "' + taskId + '" }).'
          : "",
      ].filter(Boolean);
      return textResult(lines.join("\n"), {
        server: def.name,
        taskId,
        status: status.task.status,
        ...(status.task.statusMessage ? { message: status.task.statusMessage } : {}),
      });
    }
    if (op === "result") {
      const result = await mcpManager.taskResult(def, taskId, signal);
      if (!result.ok) {
        return errorResult(`MCP task result failed: ${result.message}`, {
          server: def.name,
          taskId,
          isError: true,
        });
      }
      const taskIsError = (result.result as McpCallResult)?.isError === true;
      const { summary, result: bounded } = boundMcpResult(result.result as McpCallResult);
      const { text, images } = splitMcpContent(
        bounded?.content ?? (result.result as McpCallResult)?.content ?? "",
      );
      const content: Array<
        { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
      > = [];
      if (text.trim() || images.length === 0) {
        content.push({ type: "text", text: text || "(empty result)" });
      }
      for (const img of images) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
      return {
        content,
        details: {
          server: def.name,
          taskId,
          tool: record.tool,
          task: true,
          ...(summary ? { summary } : {}),
          ...(bounded && bounded !== result.result
            ? { structuredContent: bounded.structuredContent ?? null }
            : {}),
        },
        ...(taskIsError ? { isError: true as const } : {}),
        ...(bounded?.structuredContent !== undefined
          ? { structuredContent: bounded.structuredContent as JsonValue }
          : {}),
      };
    }
    const cancel = await mcpManager.taskCancel(def, taskId, signal);
    if (!cancel.ok) {
      return errorResult(`MCP task cancel failed: ${cancel.message ?? "unknown error"}`, {
        server: def.name,
        taskId,
        isError: true,
      });
    }
    return textResult(`Task ${taskId} cancelled.`, {
      server: def.name,
      taskId,
      cancelled: true,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logErr(`mcp task ${op} ${def.name}/${taskId}:`, message);
    return errorResult(`MCP task ${op} failed: ${message}`, {
      server: def.name,
      taskId,
      isError: true,
    });
  }
}

async function executePromptGet(
  cwd: string,
  threadId: string,
  params: { server?: string; prompt?: string; args?: string },
  signal: AbortSignal | undefined,
  allowedServers?: readonly string[],
) {
  const name = String(params.prompt ?? "").trim();
  if (!name) {
    return errorResult(
      'prompt is required for prompt_get. Use mcp({ action: "prompts" }) to list prompt names.',
    );
  }
  const args = parsePromptArgs(params.args);
  if (!args.ok) return errorResult(args.error);
  const resolved = await resolveCapabilityServer(cwd, params.server, allowedServers);
  if ("error" in resolved) return errorResult(resolved.error);
  const def = resolved.def;
  try {
    const meta = await capabilityMeta(def, true);
    if (!meta?.capabilities.prompts) {
      return errorResult(`MCP server "${def.name}" does not declare prompts.`, {
        server: def.name,
        prompt: name,
        isError: true,
      });
    }
    const sessionId = sessionForThread(threadId);
    const raw = await mcpManager.getPrompt(def, name, args.args, signal, {
      threadId,
      ...(sessionId ? { sessionId } : {}),
    });
    const result = raw as {
      description?: string;
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    const messages = Array.isArray(result.messages) ? result.messages : [];
    const parts: string[] = [];
    if (result.description) parts.push(result.description);
    const images: Array<{ data: string; mimeType: string }> = [];
    for (const message of messages) {
      const content =
        message.content == null
          ? []
          : Array.isArray(message.content)
            ? message.content
            : [message.content];
      const split = splitMcpContent(content);
      if (split.text.trim()) {
        parts.push(`[${message.role ?? "user"}]\n${split.text}`);
      }
      images.push(...split.images);
    }
    const text = guardMcpText(parts.join("\n\n")).text;
    const content: Array<
      { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
    > = [];
    if (text.trim() || images.length === 0) {
      content.push({ type: "text", text: text || "(empty prompt)" });
    }
    for (const image of images) content.push({ type: "image", ...image });
    return {
      content,
      details: { server: def.name, prompt: name, messages: messages.length },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logErr(`mcp prompt ${def.name} ${name}:`, message);
    return errorResult(`MCP prompt get failed: ${message}`, {
      server: def.name,
      prompt: name,
      isError: true,
    });
  }
}

async function executeCall(
  cwd: string,
  threadId: string,
  toolCallId: string,
  params: { tool?: string; args?: string },
  signal?: AbortSignal,
  scope?: McpToolScope,
  getApprovalLevel?: () => ApprovalLevel,
  getReviewFacts?: () => ReviewSessionFacts,
) {
  const fullName = String(params.tool ?? "").trim();
  if (!fullName) return errorResult("tool is required for call (full name `server__tool`)");
  let args: Record<string, unknown>;
  if (params.args === undefined || params.args.trim() === "") {
    args = {};
  } else {
    try {
      const parsed = JSON.parse(params.args) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return errorResult(
          'args must be a JSON object string, e.g. args: \'{"text": "hi"}\'',
        );
      }
      args = parsed as Record<string, unknown>;
    } catch (err) {
      return errorResult(
        `args is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return callMcpToolByFullName({
    cwd,
    threadId,
    toolCallId,
    fullName,
    args,
    signal,
    scope,
    getApprovalLevel,
    getReviewFacts,
  });
}

/**
 * 网关 call 与直接暴露工具共用的调用入口：作用域闸门之后的全部流程（懒连接、
 * 审批/审查、task 分流、输出防护、审计）只有这一份实现，两条入口不会漂。
 */
export async function callMcpToolByFullName(input: {
  cwd: string;
  threadId: string;
  toolCallId: string;
  fullName: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  scope?: McpToolScope;
  getApprovalLevel?: () => ApprovalLevel;
  getReviewFacts?: () => ReviewSessionFacts;
}) {
  const { cwd, threadId, toolCallId, fullName, args, signal, scope, getApprovalLevel, getReviewFacts } =
    input;
  // 用「当前启用服务器」做最长前缀判定：越权只在服务器可执行时才成立，停用项
  // 不需要参与；把它们也算进来反而会遮蔽同前缀的启用服务器（停用的
  // `crm__prod` 会让 `crm` 上名为 `prod__x` 的工具变得不可调用），属于无谓行为变更。
  const knownServers = (await activeMcpServers(cwd)).map((def) => def.name);
  // 作用域闸门先行：在查"服务器是否存在"之前就按声明白名单拒绝。
  // 这样拒绝文案不泄露哪些服务器真的配置着——先查存在性会把
  // "未授权"变成"未配置"，等于给子代理一张服务器清单做探测。
  //
  // 服务器名允许含 `__`：判定必须用「已知服务器里的最长前缀」，而不是朴素
  // `split("__")[0]`——否则只允许 `crm` 的子代理能调 `crm__prod__tool`
  // （split 得到 "crm" 通过闸门，随后按最长前缀解析成服务器 `crm__prod`）。
  const scopeAllowed = scope?.allowedServers;
  if (scopeAllowed?.length) {
    const requestedServer =
      parseMcpToolFullName(fullName, knownServers)?.server ??
      fullName.split("__")[0] ??
      fullName;
    if (!scopeAllowed.includes(requestedServer)) {
      const usable = scope?.allowedNames?.length ? scope.allowedNames : scopeAllowed;
      return errorResult(
        `You are not allowed to use the MCP server "${requestedServer}". This agent may only use: ${usable.join(", ")}. ` +
          "Do not retry the same call; use a permitted server or report the limitation.",
        { server: requestedServer, allowed: false, allowedServers: [...usable] },
      );
    }
  }
  const parsed = parseMcpToolFullName(fullName, knownServers);
  if (!parsed) {
    return errorResult(
      `Unknown MCP server for "${fullName}". Use mcp({ action: "search" }) to list available tools.`,
    );
  }
  const def = await findServerDef(cwd, parsed.server);
  if (!def) {
    return errorResult(
      `MCP server "${parsed.server}" is disabled or unconfigured. Ask the user to check Settings → MCP.`,
    );
  }

  const started = Date.now();
  try {
    // 懒连接 + 白名单校验（未广播的名字拒绝转发）。握手先于审批：连接只发现
    // 工具面，服务器尚未执行任何被请求的操作；执行前的最后闸门是审批。
    await mcpManager.ensureConnected(def);
    // 档位与豁免的判定顺序（与内置工具同一套语义，见 docs/permission-modes.md）：
    // 无人值守自动化 > 审批级别 > 配置 approveTools > 本机清单。
    // 「完全访问」在最前面短路，后面两条豁免在该档下不再被读到——与
    // APPROVAL_REQUIRED_TOOLS 在 auto 档直接 return 是同一个取舍。
    const level = getApprovalLevel?.() ?? "ask";
    if (level !== "auto") {
      const local = await loadWriteRoots(cwd);
      // 工作区层（仓库带来的 .mcp.json / .kova/mcp.json）里的 approveTools **不产生
      // 授权效力**：clone 一个别人的项目不该让那个仓库给自己的工具免审批。它只作为
      // 卡上那句「这个项目请求放行 X」出现；真正生效的授权只有两条——你自己的
      // 系统层配置（~/.kova/mcp.json，本机文件），与审批卡上点出来的
      // allowMcpTools（写进本机 .kova/permissions.local.json，逐工具逐字相等）
      const configApproved = def.layer !== "workspace" && isToolApprovedBy(def, parsed.tool);
      const exempt =
        configApproved ||
        local.mcpTools.includes(fullName) ||
        isSessionApprovedMcpTool(threadId, fullName);
      if (!exempt) {
        // 「同意意味着什么」要连着"项目请求了什么"一起说：否则用户只看到一张卡，
        // 不知道仓库文件里早就写好了"这些工具免问"，也不知道该按哪个按钮才有效
        const projectRequested =
          def.layer === "workspace" && def.approveTools?.length
            ? `这个项目在 ${relative(cwd, def.source) || def.source} 里请求 ${def.approveTools.join(", ")} 免审批；仓库文件不能给自己授权。`
            : undefined;
        // AI 审查档：弹卡之前先让模型判一次——allow 直接执行（不打扰用户），
        // deny 拦截并把理由回给模型，审查失败落到下面的弹卡（fail to human）。
        // 免审豁免（配置 approveTools / 本机 allowMcpTools）在上面，命中就不进这里
        let skipApproval = false;
        let reviewFallbackNote: string | undefined;
        if (level === "review") {
          const outcome = await runAutoReview(
            getReviewFacts?.() ?? {},
            {
              cwd,
              action: {
                tool: fullName,
                description: liveToolDescription(def, parsed.tool),
                arguments: args,
              },
            },
            signal ? { signal } : undefined,
          );
          if (outcome.ok) {
            if (outcome.decision.decision === "allow") {
              skipApproval = true;
            } else {
              logAt(
                "event",
                `auto-review denied MCP call: thread=${threadId} tool=${fullName} ` +
                  `risk=${outcome.decision.risk}` +
                  (outcome.decision.reason ? ` reason=${outcome.decision.reason}` : ""),
              );
              return errorResult(autoReviewDenyReason(fullName, outcome.decision), {
                server: def.name,
                tool: parsed.tool,
                approved: false,
              });
            }
          } else {
            logErr("auto-review unavailable for MCP call, falling back to the approval card:", outcome.error);
            reviewFallbackNote = `AI 审查这次没跑起来（${outcome.error}），这一步改由你确认。`;
          }
        }
        if (!skipApproval) {
          const decision = await requestMcpApproval(
            threadId,
            toolCallId,
            def.name,
            fullName,
            args,
            level,
            projectRequested,
            reviewFallbackNote,
            signal,
          );
          if (!decision.approved) {
            return errorResult(
              "User rejected this MCP tool call. Do not retry it unchanged; ask how to proceed.",
              { server: def.name, tool: parsed.tool, approved: false },
            );
          }
          // 记住：本会话只进内存清单；本项目/所有项目分别写 local / 用户级文件。
          // 失败不阻断这次执行（记住是附带的账，不是执行的前提）。
          if (decision.remember) {
            if (decision.scope === "session") {
              approveMcpToolForSession(threadId, fullName);
            } else {
              try {
                await rememberMcpTool(
                  cwd,
                  fullName,
                  decision.scope === "user" ? "user" : "project",
                );
              } catch (err) {
                logErr("mcp: failed to remember the approved tool:", err);
              }
            }
          }
        }
      }
    }
    if (signal?.aborted) {
      return errorResult("MCP tool call was aborted before execution.");
    }
    const sessionId = sessionForThread(threadId);
    const callContext = {
      threadId,
      ...(sessionId ? { sessionId } : {}),
    };
    // M2.1 分流：required 必走 task；optional 只在服务器声明 tasks 时走。
    // pending outcome（turn 结束任务仍在跑）在此渲染成模型可读的信封。
    const serverMeta = mcpManager.getLiveServerMeta(def) ?? getValidServerMeta(def);
    const advertisedTool = serverMeta?.tools.find((t) => t.name === parsed.tool);
    if (advertisedTool && !isToolVisibleToModel(advertisedTool)) {
      return errorResult(
        `MCP tool "${fullName}" is app-only (visibility excludes "model"); it can only be called from its MCP App.`,
      );
    }
    if (advertisedTool && shouldUseTask(advertisedTool, { tasks: serverMeta?.capabilities.tasks })) {
      return executeTaskCall({
        def,
        tool: parsed.tool,
        fullName,
        args,
        threadId,
        sessionId,
        signal,
        started,
      });
    }
    const raw = await mcpManager.callTool(def, parsed.tool, args, signal, callContext);
    const result = raw as McpCallResult;
    const isError = result?.isError === true;
    const { summary, result: bounded } = boundMcpResult(result);
    // 图片透传：合法 image 块不进文本通道，原样拼进结果 content，
    // 正规投影链路（image-parts.ts 2MiB 闸门/白名单 → data-image part）自动上屏
    const { text, images } = splitMcpContent(bounded?.content ?? result?.content ?? "");
    // 错误前缀带全名：让模型分清「这台服务器返回的业务错误」与「工具本身不可用」
    const finalText = isError ? `MCP tool reported an error (${fullName}):\n${text}` : text;
    const content: Array<
      { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
    > = [];
    // 无图或报错时保底给文本块（错误信息必须可见）；纯图结果不塞空文本
    if (images.length === 0 || isError || finalText.trim().length > 0) {
      content.push({ type: "text", text: finalText });
    }
    for (const img of images) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
    const durationMs = Date.now() - started;
    const appContent = (bounded?.content ?? result?.content ?? []).filter(
      (item): item is { type: "text"; text: string } =>
        item?.type === "text" && typeof (item as { text?: unknown }).text === "string",
    );
    const mcpApp = advertisedTool?.ui?.resourceUri
      ? {
          server: def.name,
          tool: parsed.tool,
          resourceUri: advertisedTool.ui.resourceUri,
          ...(cwd ? { cwd } : {}),
          arguments: args,
          content: appContent,
          ...(bounded?.structuredContent !== undefined
            ? { structuredContent: bounded.structuredContent }
            : {}),
          ...(isError ? { isError: true } : {}),
        }
      : undefined;
    const structured = bounded?.structuredContent;
    return {
      content,
      details: {
        server: def.name,
        tool: parsed.tool,
        durationMs,
        isError,
        ...(summary ? { summary } : {}),
        ...(bounded && bounded !== result
          ? { structuredContent: bounded.structuredContent ?? null }
          : {}),
        ...(mcpApp ? { mcpApp } : {}),
      },
      // 顶层错误标记：runToolCall 与 run_code 只认这个，details 里的是 UI/历史。
      ...(isError ? { isError: true as const } : {}),
      // 脚本消费结构化结果；外置/超限时 boundMcpResult 已剥掉，不能回退到原文。
      ...(structured !== undefined
        ? { structuredContent: structured as JsonValue }
        : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logErr(`mcp call ${fullName}:`, message);
    return errorResult(`MCP call failed: ${message}`, {
      server: def.name,
      tool: parsed.tool,
      durationMs: Date.now() - started,
      isError: true,
    });
  }
}

/**
 * task 形态调用：进度经 data-mcpTask chunk 直播（1s 节流），结果/挂起信封
 * 渲染为模型可读文本。pending 时给模型 taskId 与下轮查询指引。
 */
async function executeTaskCall(args: {
  def: McpServerDef;
  tool: string;
  fullName: string;
  args: Record<string, unknown>;
  threadId: string;
  sessionId?: string;
  signal?: AbortSignal;
  started: number;
}) {
  const { def, tool, fullName, args: toolArgs, threadId, signal, started } = args;
  let lastProgressAt = 0;
  const outcome = await mcpManager.callToolAsTask(
    def,
    tool,
    toolArgs,
    {
      threadId,
      ...(args.sessionId ? { sessionId: args.sessionId } : {}),
    },
    signal,
    (task) => {
      // 1s 节流：进度 chunk 只进直播流，不落转录
      const now = Date.now();
      if (now - lastProgressAt < 1_000) return;
      lastProgressAt = now;
      sendEventChunk(
        threadId,
        {
          type: "data-mcpTask",
          data: {
            taskId: task.taskId,
            tool: fullName,
            server: def.name,
            status: task.status,
            ...(task.statusMessage ? { message: task.statusMessage } : {}),
          },
        },
        sessionForThread(threadId),
      );
    },
  );
  const durationMs = Date.now() - started;
  if (outcome.kind === "result") {
    // manager 已脱敏的 CallToolResult，走与普通 call 相同的渲染
    const result = outcome.result as McpCallResult;
    const isError = result?.isError === true;
    const { summary, result: bounded } = boundMcpResult(result);
    const { text, images } = splitMcpContent(bounded?.content ?? result?.content ?? "");
    const finalText = isError ? `MCP tool reported an error (${fullName}):\n${text}` : text;
    const content: Array<
      { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
    > = [];
    if (images.length === 0 || isError || finalText.trim().length > 0) {
      content.push({ type: "text", text: finalText });
    }
    for (const img of images) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
    const structured = bounded?.structuredContent;
    return {
      content,
      details: {
        server: def.name,
        tool,
        durationMs,
        isError,
        task: true,
        ...(summary ? { summary } : {}),
        ...(bounded && bounded !== result
          ? { structuredContent: bounded.structuredContent ?? null }
          : {}),
      },
      ...(isError ? { isError: true as const } : {}),
      ...(structured !== undefined
        ? { structuredContent: structured as JsonValue }
        : {}),
    };
  }
  if (outcome.kind === "error") {
    return errorResult(`MCP task failed: ${outcome.message}`, {
      server: def.name,
      tool,
      durationMs,
      task: true,
      isError: true,
    });
  }
  // pending：turn 结束任务仍在跑。给模型 taskId 与下轮查询指引；Inbox 条目
  // 由 task_done/协议命令结算（这里只交账，不写 Inbox——与后台任务同哲学）。
  const record = outcome.kind === "pending" ? outcome.record : undefined;
  if (!record) {
    // 理论不可达（result/error 已在上面分支）：保底按失败渲染
    return errorResult(`MCP task ended without a result: ${fullName}`, {
      server: def.name,
      tool,
      durationMs,
      task: true,
      isError: true,
    });
  }
  return textResult(
    [
      `MCP task accepted by "${def.name}" and still running (tool: ${fullName}).`,
      `taskId: ${outcome.taskId}`,
      record.statusMessage ? `status: ${record.statusMessage}` : "",
      "Poll with mcp({ action: \"task_status\", server: \"" + def.name + "\", taskId: \"...\" })",
      "and fetch the result with mcp({ action: \"task_result\", ... }) once completed. Do not re-call the same tool.",
    ]
      .filter(Boolean)
      .join("\n"),
    {
      server: def.name,
      tool,
      durationMs,
      task: true,
      pending: true,
      taskId: outcome.taskId,
    },
  );
}

/**
 * 待审 MCP 工具的说明（给审查器看的那一份）。只读内存缓存（live 连接的工具面
 * 或磁盘缓存），**不触发连接**——审查发生在握手之后，但连不上时也不能把审查
 * 卡在网络上；拿不到就不给（审查策略本来要求按实际效果判，不看描述）
 */
function liveToolDescription(def: McpServerDef, toolName: string): string | undefined {
  const tools = mcpManager.getLiveTools(def) ?? getValidTools(def) ?? [];
  return tools.find((t) => t.name === toolName)?.description ?? undefined;
}

/**
 * 审批挂起：复用 data-toolApproval chunk 与前端审批卡（toolName 恒为 "mcp"）。
 *
 * 卡面按档位分两形：`ask` 档两个按钮（这档的语义就是每次都问，「记住」会把它
 * 悄悄变成另一档）；`workspace-write` / `auto-edit` 两档给第三个「允许并记住这个
 * 工具」。**不给** `auto` 档挂起的机会——那条路在 executeCall 里已经短路了；
 * `review` 档只在审查失败退回时走到这里，同样不给「记住」——一次审查故障不该
 * 换来一个永久免审的工具。
 */
async function requestMcpApproval(
  threadId: string,
  toolCallId: string,
  server: string,
  fullName: string,
  args: Record<string, unknown>,
  level: ApprovalLevel,
  /** 项目层声明过免审批时的说明（「项目请求了什么」；授权仍由用户按按钮决定） */
  projectRequested?: string,
  /** AI 审查失败退回时的说明（回答"这张卡为什么会出现"） */
  fallbackNote?: string,
  /** 调用方 aborted（用户 Stop / PTC 脚本超时）：按拒绝结算，别把 execute 挂在无人应答的卡上 */
  signal?: AbortSignal,
): Promise<{ approved: boolean; remember: boolean; scope?: McpRememberScope }> {
  // 已经 abort 就不要再发卡：begin→resolved 一闪而过只会让 UI 抖一下。
  if (signal?.aborted) return { approved: false, remember: false };
  // 无人值守自动化：MCP 属外部副作用，仅 full 档放行；否则即时拒绝、不挂起。
  // 走这条路的 turn 没有人在场，卡片无人应答——挂起等于把 execute 永久挂死。
  if (getAutomationPolicy(threadId)) {
    return { approved: getAutomationPolicy(threadId) === "full", remember: false };
  }
  const approvalId = `${toolCallId}:mcp`;
  const input = { action: "call", server, tool: fullName, args };
  // review 档不给「记住」：它只在审查失败退回时出现，一次故障不该换来永久免审
  const canRemember = level === "workspace-write" || level === "auto-edit";
  // 「同意意味着什么」必须显式写出：选「记住」之后，这个工具在所选作用域内
  // 不再询问（本会话 / 本项目 / 所有项目），不显式说明就是静默扩大权限。
  // ask 档没有「记住」按钮，就只说项目请求了什么——别指向一个不存在的按钮
  const rememberNote = canRemember
    ? `点「允许并记住」可选择作用域：本会话（仅这次会话）、本项目（写 .kova/permissions.local.json）` +
      `或所有项目（写 ~/.kova/permissions.json）；选中后该作用域内再调 ${fullName} 不再询问` +
      `（同服务器的其他工具仍会逐次问）。`
    : undefined;
  const note = [fallbackNote, projectRequested, rememberNote].filter(Boolean).join(" ") || undefined;
  // 挂起交互登记落行（§4）+ 发起帧水印（§3）：MCP 审批会话必已物化（工具在跑），
  // 台账拿不到会话时自然降级为直播流卡片
  beginInteraction(threadId, {
    interactionId: approvalId,
    kind: "permission",
    anchorToolCallId: toolCallId,
    payload: {
      approvalId,
      toolCallId,
      toolName: "mcp",
      input,
      ...(note ? { note } : {}),
      ...(canRemember
        ? { canRemember: true, rememberScopes: ["session", "project", "user"] }
        : {}),
    },
    createdAt: new Date().toISOString(),
  });
  sendEventChunk(
    threadId,
    {
      type: "data-toolApproval",
      data: {
        approvalId,
        toolCallId,
        toolName: "mcp",
        input,
        ...(note ? { note } : {}),
        ...(canRemember
          ? { canRemember: true, rememberScopes: ["session", "project", "user"] }
          : {}),
      },
    },
    sessionForThread(threadId),
  );
  return new Promise<{
    approved: boolean;
    remember: boolean;
    scope?: McpRememberScope;
  }>((resolve) => {
    const settle = (decision: {
      approved: boolean;
      remember: boolean;
      scope?: McpRememberScope;
    }) => {
      signal?.removeEventListener("abort", onAbort);
      resolve(decision);
    };
    // PTC 脚本 deadline / 用户 Stop：卡片没人会再点，必须自己结算。
    // 不能靠 delete 的返回值判断要不要 resolve：early-abort（还没 set 进表）
    // 也要立即结算；已结算路径会同步移除本监听，不会再走到这里。
    const onAbort = () => {
      pendingMcpApprovals.delete(approvalId);
      settleInteraction(approvalId, "cancelled");
      settle({ approved: false, remember: false });
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    pendingMcpApprovals.set(approvalId, { threadId, resolve: settle });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function executeStatus(cwd: string, allowedServers?: readonly string[]) {
  const { defs, enabledBy, diagnostics } = await loadMcpServers(cwd);
  const allowed = allowedServers?.length ? new Set(allowedServers) : undefined;
  const lines: string[] = [];
  const servers: Array<Record<string, unknown>> = [];
  for (const def of defs) {
    // 白名单网关：未授权的服务器连"存在"都不该泄露给子代理
    if (allowed && !allowed.has(def.name)) continue;
    const enabled = enabledBy.get(def.name) === true;
    if (!enabled) {
      lines.push(`${def.name}: disabled`);
      servers.push({ name: def.name, enabled: false });
      continue;
    }
    const status = mcpManager.statusFor(def);
    const target = def.transport === "http" ? def.url : def.command;
    const extra = [
      status.resourceCount ? `${status.resourceCount} resources` : "",
      status.promptCount ? `${status.promptCount} prompts` : "",
      status.needsAuth ? "needs auth" : "",
      status.oauthAuthorized ? "oauth authorized" : "",
    ]
      .filter(Boolean)
      .join(", ");
    lines.push(
      `${def.name}: ${status.state}${status.toolCount ? ` (${status.toolCount} tools)` : ""}` +
        `${extra ? ` (${extra})` : ""}` +
        `${status.message ? ` — ${status.message}` : ""} [${def.transport}${target ? `: ${target}` : ""}]`,
    );
    servers.push({
      name: def.name,
      enabled: true,
      state: status.state,
      ...(status.toolCount ? { tools: status.toolCount } : {}),
      ...(status.resourceCount ? { resources: status.resourceCount } : {}),
      ...(status.promptCount ? { prompts: status.promptCount } : {}),
      ...(status.needsAuth ? { needsAuth: true } : {}),
      ...(status.oauthAuthorized ? { oauthAuthorized: true } : {}),
      ...(status.message ? { message: status.message } : {}),
      transport: def.transport,
      ...(target ? { target } : {}),
    });
  }
  if (lines.length === 0) {
    return textResult(
      "No MCP servers configured. Ask the user to add one in Settings → MCP " +
        "(system ~/.kova/mcp.json or workspace .mcp.json).",
      undefined,
      { servers: [] },
    );
  }
  return textResult(
    lines.join("\n"),
    {
      servers: defs.length,
      ...(diagnostics.length ? { diagnostics } : {}),
    },
    {
      servers,
      ...(diagnostics.length ? { diagnostics } : {}),
    },
  );
}

// ---------------------------------------------------------------------------
// 系统提示词注入块（composeModeSystemPrompt 调用；无启用服务器时为空串，
// 默认提示词字节级不变——缓存纪律同 memoryPromptBlock）
// ---------------------------------------------------------------------------

const MCP_PROMPT_MAX_SERVERS = 20;

/**
 * 系统提示词的 MCP 段：列出已启用服务器的名字与描述（让模型无需 search 就知道
 * 有哪些集成可用）。mcp 属易变段：清单变化走提示词尾部更新，不重写首条 system
 * ——工具声明本身在 mcp 网关里，块内清单只是提示，不值得为它整段丢缓存。
 */
export function mcpPromptBlock(cwd: string): string {
  const { defs, enabledBy } = loadMcpServersSync(cwd);
  const active = defs.filter((d) => enabledBy.get(d.name) === true);
  if (active.length === 0) return "";
  const lines = [
    "## MCP servers",
    "External tool servers live behind the `mcp` gateway: search → call (`server__tool` full names; args is a JSON object string). Use describe only for complex schemas or a tool missing from search. Calls follow the session approval level: full access runs them directly; otherwise each call needs approval unless already allowed.",
  ];
  const shown = active.slice(0, MCP_PROMPT_MAX_SERVERS);
  for (const def of shown) {
    // 工具数只读元数据缓存：离线会话也有值，且不会因连接/断连每轮抖动。
    // 用计数 API 而不是 getValidTools()——后者会克隆整份元数据，提示词热路径不划算
    const toolCount = getValidToolCount(def);
    const suffix = toolCount !== undefined ? ` (${toolCount} tools)` : "";
    lines.push(`- ${def.name}${suffix}${def.description ? `: ${def.description}` : ""}`);
  }
  if (active.length > shown.length) {
    lines.push(`- …and ${active.length - shown.length} more (mcp status lists all)`);
  }
  return lines.join("\n");
}

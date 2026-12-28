/**
 * Kova NDJSON-over-WebSocket 网关核心（传输无关，无 Electron 依赖）。
 *
 * 被两处复用，保持同一套线上语义：
 * - apps/electron/main/remote.ts：桌面远程访问网关（policy: "denylist"，兼容既有远程 UI；
 *   token 走 kv 加密存储；cloudflared 隧道仍由 Electron 侧管理）；
 * - packages/pi-harness/src/server/serve.ts：standalone `--serve` 常驻服务
 *   （policy: "allowlist"，默认只放行会话/聊天类命令，桌面管理面需 --allow-admin）。
 *
 * 握手（未认证连接只能发这两条）：
 *   {"type":"pair","code":"483920"} → {"type":"paired","token":".."}
 *   {"type":"auth","token":".."}    → {"type":"authed","accepted":true}
 * 认证后为 harness 原样 NDJSON 帧；客户端 id 重写为内部唯一 id，回帧还原。
 * 安全：配对码 6 位仅存内存、每连接失败 5 次断开、10 秒未认证超时、全局失败速率限制；
 * token 由调用方提供（字符串或动态 provider）。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize, relative, isAbsolute } from "node:path";
import { createHash, randomInt } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";

const MAX_PAIR_ATTEMPTS = 5;
const AUTH_TIMEOUT_MS = 10_000;
const OUTBOUND_QUEUE_LIMIT = 2048;
/** ws.send 只是写入 ws 内部缓冲；单连接待发送字节超过上限时按背压踢线，避免慢客户端吃内存 */
const MAX_OUTBOUND_BUFFER_BYTES = 16 * 1024 * 1024;
const PROMPT_SEEN_LIMIT = 1024;
/** 同一 prompt 在首次受理完成前最多挂多少个重复等待者（防恶意重放堆积） */
const PROMPT_INFLIGHT_WAITERS_LIMIT = 16;
/** 正在转发的 prompt 上限（防迟迟不 resolve 的 onClientLine 堆积无界条目） */
const MAX_INFLIGHT_PROMPTS = 1024;
const MAX_WS_PAYLOAD_BYTES = 64 * 1024 * 1024;
/** 全局（跨连接）认证失败限速：60s 内累计 20 次失败后锁定 30s，防暴力猜配对码/token */
const AUTH_FAILURE_WINDOW_MS = 60_000;
const AUTH_FAILURE_LIMIT = 20;
const AUTH_BLOCK_MS = 30_000;

/** policy: "denylist" 时拒绝转发的桌面管理面（与旧 remote.ts 保持同一份集合） */
export const SERVER_DENIED_TYPES = new Set([
  // Agent Teams 写操作（桌面专属）
  "team_message",
  "team_stop",
  "team_pause",
  "team_resume",
  "team_retry",
  "team_accept",
  "team_merge",
  "team_note_add",
  "team_done",
  "set_credential",
  "delete_credential",
  "list_credentials",
  "add_custom_provider",
  "delete_custom_provider",
  "toggle_custom_provider",
  "test_provider",
  "fetch_models",
  "save_mcp_server",
  "delete_mcp_server",
  "set_mcp_server_enabled",
  "test_mcp_server",
  "authorize_mcp_server",
  "revoke_mcp_server_auth",
  "list_mcp_servers",
  "reload_mcp_connections",
  "get_mcp_server_tools",
  "list_mcp_resources",
  "read_mcp_resource",
  "list_mcp_prompts",
  "get_mcp_prompt",
  "get_mcp_server_log",
  "get_mcp_audit_log",
  "save_skill",
  "delete_skill",
  "set_skill_enabled",
  "set_skills_enabled",
  "save_subagent",
  "delete_subagent",
  "set_subagent_enabled",
  "write_memory_file",
  "set_memory",
  "set_personalization",
  "set_hooks",
  "get_hooks",
  "add_project_dir",
  "remove_project_dir",
  "update_model",
  "set_provider_filter",
  "set_thinking_maps",
  "uhp_get_settings",
  "uhp_status",
  "uhp_start",
  "uhp_stop",
  "uhp_set_settings",
  "uhp_rotate_key",
  "uhp_list_harnesses",
  "uhp_save_harness",
  "uhp_delete_harness",
  "uhp_client_list_servers",
  "uhp_client_save_server",
  "uhp_client_delete_server",
  "uhp_client_discover",
  "automation_run",
  "automation_save",
  "automation_delete",
  "automation_set_enabled",
  "automation_run_now",
  "automation_history_delete",
  "list_triggers",
  "save_trigger",
  "delete_trigger",
  "set_trigger_enabled",
  "regenerate_trigger_secret",
  "test_trigger",
  "automation_trigger_fire",
  // 受管 worktree 管理面（桌面专属）
  "worktree_repos",
  "worktree_list",
  "worktree_create",
  "worktree_remove",
  "worktree_restore",
  "worktree_purge",
  "worktree_branch",
  "worktree_bind_session",
  "worktree_settings_get",
  "worktree_settings_set",
  "worktree_remove_unbound",
]);

/** policy: "allowlist"（--serve 默认）放行的会话/聊天类命令；新增命令须显式加入或走 --allow-admin。 */
export const PUBLIC_CLIENT_ALLOWED_TYPES = new Set([
  // 握手/基础
  "ping",
  "hello",
  "get_capabilities",
  // 会话与对话
  "prompt",
  "abort",
  "new_session",
  "list_sessions",
  "thread_snapshot",
  "get_history",
  "list_running",
  "delete_session",
  "rename_session",
  "archive_session",
  "mark_session_read",
  "mark_session_unread",
  "fork_session",
  "handoff_session",
  "create_side_session",
  "promote_side_session",
  "truncate_session",
  "reload_session",
  "set_session_cwd",
  "set_session_project",
  "context_info",
  "session_summary",
  "compact",
  "list_recoverable_sessions",
  "run_resume",
  // 交互（审批/提问）
  "tool_confirm",
  "question_answer",
  "question_partial",
  "list_pending",
  // 队列
  "queue_cancel",
  "queue_promote",
  "queue_steer",
  "queue_clear",
  "queue_pop",
  "queue_pause",
  "queue_resume",
  "queue_move",
  "get_queue_state",
  // 目标/待办/后台
  "get_goal_state",
  "goal_resume",
  "goal_clear",
  "goal_set_limit",
  "goal_set_objective",
  "goal_confirm_criteria",
  "goal_reject_criteria",
  "goal_skip_criteria",
  "goal_edit_criteria",
  "get_todo_state",
  "get_bg_tasks",
  "stop_bg_task",
  "stop_subagent",
  "get_subagent_activity",
  "send_subagent_message",
  "get_planning_state",
  // 模型/模式（会话级切换）
  "set_mode",
  "set_model",
  "get_model",
  "list_models",
  "list_custom_providers",
  "set_last_used_model",
  "set_thinking",
  "lookup_thinking_seed",
  "get_commands",
  "get_app_mode",
  "get_provider_filter",
  "get_question_settings",
  "get_message_stream_settings",
  // 收件箱
  "list_inbox",
  "inbox_item",
  "inbox_action",
  "inbox_update",
  // 搜索/轨迹/检查点/团队只读
  "search",
  "search_default",
  "search_history_add",
  "search_history_clear",
  "trace_query",
  "trace_live_query",
  "turn_shot_read",
  "checkpoint_status",
  "checkpoint_diff",
  "checkpoint_undo",
  "team_snapshot",
  "list_projects",
  "get_project_dirs",
]);

/** Inbox 动作级拒绝（与旧 remote.ts 同口径；即使 allowlist 放行 inbox_action） */
export const SERVER_DENIED_INBOX_ACTIONS = new Set(["retry"]);

/** 无 id 自发通知白名单（原样广播给全部已认证连接） */
export const SERVER_BROADCAST_TYPES = new Set([
  "turn_changed",
  "session_state",
  "subagent_activity",
  "automation_fired",
  "automation_run_done",
  "plugin_op_result",
  "mcp_auth_result",
  "sessions_changed",
  "hook_message",
  "projects_changed",
  "inbox_changed",
  "context_changed",
  "team_changed",
  "design_themes",
  "design_theme_set",
  "thread_event",
  "pi_restarted",
]);

/* ------------------------------ HTTP 静态页 ------------------------------ */

const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript",
  mjs: "text/javascript",
  css: "text/css",
  json: "application/json",
  map: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  txt: "text/plain; charset=utf-8",
  webmanifest: "application/manifest+json",
  wasm: "application/wasm",
};

const PAGE_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; font-src 'self' data:; " +
  "connect-src 'self' ws: wss:; worker-src 'self' blob:; frame-src 'self' data: blob:; " +
  "media-src 'self' data: blob:; object-src 'none'; base-uri 'self'; form-action 'self'";

function defaultHintPage(webDir: string | null): string {
  return (
    `<!doctype html><meta charset="utf-8"><title>Kova Agent Server</title>` +
    `<body style="font-family:system-ui;padding:2rem"><h2>Kova Agent Server</h2>` +
    `<p>Web UI 未构建${webDir ? `（${webDir} 不存在）` : ""}；API 端点：<code>ws://&lt;host&gt;:&lt;port&gt;/ws</code>，` +
    `健康检查：<code>/healthz</code>。</p>` +
    `<p>需要网页界面时，先执行 <code>bun run build:renderer</code> 并用 <code>--web-dir</code> 指向产物目录。</p></body>`
  );
}

/* ------------------------------ 网关 ------------------------------ */

export type GatewayPolicy = "denylist" | "allowlist";

export type AgentGatewayOptions = {
  host: string;
  port: number;
  /** 固定 token 或动态 provider（Electron 用 kv 加密存储，每次鉴权读取） */
  token: string | (() => string);
  /** 静态网页目录（通常为 apps/desktop/out 或 apps/electron/renderer-out） */
  webDir?: string | null;
  /** webDir 不存在时的提示页 HTML（缺省通用提示） */
  hintHtml?: string;
  /** 允许已认证客户端调用管理命令（模型/凭据/技能等；默认关闭） */
  allowAdmin?: boolean;
  /** 未开 allowAdmin 时的拒绝策略：denylist（兼容旧远程）或 allowlist（--serve 默认） */
  policy?: GatewayPolicy;
  /** allowlist 模式下放行的命令集合（缺省 PUBLIC_CLIENT_ALLOWED_TYPES） */
  allowedTypes?: ReadonlySet<string>;
  /** 客户端帧入口：通常写回 harness handleLine（id 已重写）；可返回 Promise（Electron 写 sidecar stdin） */
  onClientLine: (line: string) => void | Promise<void>;
  /** 日志出口；缺省静默 */
  log?: (message: string) => void;
  /** 测试用：指定配对码 */
  pairCode?: string;
};

export type AgentGatewayInfo = {
  host: string;
  port: number;
  pairCode: string;
  webDir: string | null;
  allowAdmin: boolean;
  policy: GatewayPolicy;
  connections: number;
};

export type AgentGateway = {
  /** 实际监听端口（`--port 0` 时与入参不同） */
  readonly port: number;
  /** 当前配对码（refreshPairCode 后变化，故用 getter） */
  readonly pairCode: string;
  /** harness / sidecar 自发帧入口；返回是否命中某个请求路由（用于宿主吞掉回程帧） */
  handleAgentFrame(frame: unknown): boolean;
  /** 进程换代/终止时通知已连接客户端 */
  notifyTerminated(): void;
  /** 轮换配对码（旧的立即失效） */
  refreshPairCode(): string;
  /** 踢掉全部连接（token 撤销等） */
  kickConnections(): void;
  /** 进入关停态：拒绝新升级与后续客户端命令，但允许在飞回程帧送出 */
  beginShutdown(): void;
  info(): AgentGatewayInfo;
  close(): Promise<void>;
};

type RouteEntry = {
  connId: number;
  clientId: string;
  send: (line: string) => void;
};

type ConnHandle = {
  send: (line: string) => void;
  kick: () => void;
};

function generatePairCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

function errorFrame(reqId: string | null, errorText: string): Record<string, unknown> {
  return reqId ? { id: reqId, type: "error", errorText } : { type: "error", errorText };
}

function deniedFrame(reqId: string | null): Record<string, unknown> {
  const frame = errorFrame(reqId, "该操作仅限桌面端");
  frame.error = { code: "REMOTE_DENIED", source: "runtime", retryable: false };
  return frame;
}

function textOfWsData(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data.map((b) => Buffer.from(b))).toString("utf8");
  return String(data);
}

function isTerminalFrame(v: Record<string, unknown>): boolean {
  const chunk = v.chunk as { type?: unknown } | undefined;
  if (chunk === undefined) return true;
  return chunk?.type === "finish" || chunk?.type === "error";
}

export async function startAgentGateway(options: AgentGatewayOptions): Promise<AgentGateway> {
  const resolveToken = (): string => {
    const raw = typeof options.token === "function" ? options.token() : options.token;
    if (!raw) throw new Error("agent gateway token is empty");
    return raw;
  };
  // 启动时就验证 token 可读（动态 provider 出错要尽早暴露）
  resolveToken();
  const log = options.log ?? (() => undefined);
  const webDir = options.webDir ?? null;
  const allowAdmin = options.allowAdmin === true;
  const policy: GatewayPolicy = options.policy ?? "denylist";
  const allowedTypes = options.allowedTypes ?? PUBLIC_CLIENT_ALLOWED_TYPES;
  const hintHtml = options.hintHtml ?? defaultHintPage(webDir);

  const routes = new Map<string, RouteEntry>();
  const conns = new Map<number, ConnHandle>();
  const authedTxs = new Map<number, (line: string) => void>();
  const seenPrompts = new Map<string, true>();
  /** 已转发、尚未 accepted 的 prompt：并发重试先挂起等待结果，避免同一个
   *  prompt 在 resolve 前被转发两次（seenPrompts 只在成功后落账）。 */
  const inflightPrompts = new Map<
    string,
    {
      connId: number;
      waiters: Array<{ send: (line: string) => void; reqId: string }>;
    }
  >();
  let nextConnId = 1;
  let connCount = 0;
  let pairCode = options.pairCode ?? generatePairCode();
  let shuttingDown = false;
  /** 网关换代（terminated/close）代次：旧的 onClientLine 迟到 resolve 不得再落幂等账 */
  let promptEpoch = 0;
  const authFailures: number[] = [];
  let authBlockedUntil = 0;

  const authBlocked = (): boolean => Date.now() < authBlockedUntil;
  const noteAuthFailure = (): void => {
    const now = Date.now();
    if (now < authBlockedUntil) return;
    while (authFailures.length > 0 && now - authFailures[0]! >= AUTH_FAILURE_WINDOW_MS) {
      authFailures.shift();
    }
    authFailures.push(now);
    if (authFailures.length >= AUTH_FAILURE_LIMIT) {
      authBlockedUntil = now + AUTH_BLOCK_MS;
      authFailures.length = 0;
    }
  };
  const noteAuthSuccess = (): void => {
    authFailures.length = 0;
    authBlockedUntil = 0;
  };

  /** prompt 幂等键：不能只用 reqId——不同客户端可能各自从同一 id 编号，
   *  全局按 reqId 去重会把另一客户端的新 prompt 当重复丢弃。把会话/线程 +
   *  文本内容哈希纳入键：同一客户端重试（完全相同载荷）仍命中 duplicate；
   *  不同客户端同 id 但不同会话/内容互不影响。 */
  const promptDedupeKey = (frame: Record<string, unknown>, reqId: string): string => {
    const sid = typeof frame.sessionId === "string" ? frame.sessionId : "";
    const tid = typeof frame.threadId === "string" ? frame.threadId : "";
    const text = typeof frame.text === "string" ? frame.text : "";
    const attachments = frame.attachments === undefined ? "" : JSON.stringify(frame.attachments);
    const digest = createHash("sha256")
      .update(text)
      .update("\u0000")
      .update(attachments)
      .digest("hex");
    return `${sid}\u0000${tid}\u0000${reqId}\u0000${digest}`;
  };
  const rememberPrompt = (key: string): void => {
    seenPrompts.set(key, true);
    while (seenPrompts.size > PROMPT_SEEN_LIMIT) {
      const oldest = seenPrompts.keys().next().value;
      if (oldest === undefined) break;
      seenPrompts.delete(oldest);
    }
  };

  const acceptedFrame = (clientId: string, duplicate = false): string =>
    JSON.stringify({
      id: clientId,
      type: "accepted",
      ...(duplicate ? { duplicate: true } : {}),
    });
  const settleInflightPrompt = (
    key: string,
    outcome: { ok: true } | { ok: false; errorText: string },
  ): void => {
    const entry = inflightPrompts.get(key);
    if (!entry) return;
    inflightPrompts.delete(key);
    for (const waiter of entry.waiters) {
      if (outcome.ok) {
        waiter.send(acceptedFrame(waiter.reqId, true));
      } else {
        waiter.send(JSON.stringify(errorFrame(waiter.reqId, outcome.errorText)));
      }
    }
  };
  const failInflightForConn = (connId: number, errorText: string): void => {
    for (const [key, entry] of [...inflightPrompts]) {
      if (entry.connId !== connId) continue;
      inflightPrompts.delete(key);
      for (const waiter of entry.waiters) {
        waiter.send(JSON.stringify(errorFrame(waiter.reqId, errorText)));
      }
    }
  };
  const failAllInflightPrompts = (errorText: string): void => {
    for (const [key, entry] of [...inflightPrompts]) {
      inflightPrompts.delete(key);
      for (const waiter of entry.waiters) {
        waiter.send(JSON.stringify(errorFrame(waiter.reqId, errorText)));
      }
    }
  };

  const kickConn = (connId: number): void => {
    for (const [sid, e] of [...routes]) if (e.connId === connId) routes.delete(sid);
    const h = conns.get(connId);
    conns.delete(connId);
    authedTxs.delete(connId);
    h?.kick();
  };

  const tryRoute = (parsed: Record<string, unknown>): boolean => {
    if (routes.size === 0) return false;
    const sid = typeof parsed.id === "string" ? parsed.id : null;
    if (!sid) return false;
    const entry = routes.get(sid);
    if (!entry) return false;
    const out = { ...parsed, id: entry.clientId };
    entry.send(JSON.stringify(out));
    if (isTerminalFrame(out)) routes.delete(sid);
    return true;
  };

  const broadcast = (parsed: Record<string, unknown>): void => {
    if (parsed.id !== undefined) return;
    if (typeof parsed.type !== "string" || !SERVER_BROADCAST_TYPES.has(parsed.type)) return;
    if (authedTxs.size === 0) return;
    const line = JSON.stringify(parsed);
    for (const send of authedTxs.values()) send(line);
  };

  const handleAgentFrame = (frame: unknown): boolean => {
    let parsed: unknown = frame;
    if (typeof frame === "string") {
      try {
        parsed = JSON.parse(frame);
      } catch {
        return false;
      }
    }
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    if (tryRoute(record)) return true;
    broadcast(record);
    return false;
  };

  const serveStatic = (req: IncomingMessage, res: ServerResponse): void => {
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?")[0];
    if (pathname === "/healthz") {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify({ ok: true, name: "kova-agent-server" }));
      return;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      decoded = pathname;
    }
    const segments = decoded.replace(/^\/+/, "").split(/[\\/]/);
    if (segments.some((s) => s === "..")) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    if (!webDir || !existsSync(webDir)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(hintHtml);
      return;
    }
    const rel = segments.join("/");
    const path = rel.length === 0 ? "index.html" : rel;
    const candidates = [path];
    if (!path.endsWith(".html")) {
      candidates.push(`${path}.html`, `${path}/index.html`);
    }
    if (!path.includes(".")) {
      candidates.push("index.html");
    }
    const root = normalize(webDir);
    for (const c of candidates) {
      const file = normalize(join(root, c));
      const relToRoot = relative(root, file);
      if (
        relToRoot.length === 0 ||
        relToRoot.startsWith("..") ||
        isAbsolute(relToRoot)
      ) {
        continue;
      }
      try {
        if (statSync(file).isFile()) {
          const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
          res.writeHead(200, {
            "content-type": MIME[ext] ?? "application/octet-stream",
            "content-security-policy": PAGE_CSP,
            "cache-control": "no-cache",
          });
          res.end(readFileSync(file));
          return;
        }
      } catch {
        /* 下一个候选 */
      }
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found");
  };

  const isDenied = (mtype: string, v: Record<string, unknown>): boolean => {
    // 受管 worktree 的创建仅桌面宿主允许（任何网络客户端都拒绝）
    if (mtype === "new_session" && Boolean(v.worktree)) return true;
    if (
      mtype === "inbox_action" &&
      typeof v.action === "string" &&
      SERVER_DENIED_INBOX_ACTIONS.has(v.action)
    ) {
      return true;
    }
    if (allowAdmin) return false;
    if (policy === "allowlist") return !allowedTypes.has(mtype);
    return SERVER_DENIED_TYPES.has(mtype);
  };

  const handleConn = (ws: WebSocket): void => {
    const connId = nextConnId++;
    connCount += 1;

    const queue: string[] = [];
    let connClosed = false;
    let draining = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const schedulePump = (): void => {
      if (drainTimer || connClosed) return;
      drainTimer = setTimeout(() => {
        drainTimer = null;
        pump();
      }, 50);
      drainTimer.unref?.();
    };
    const pump = (): void => {
      if (draining || connClosed) return;
      draining = true;
      while (queue.length > 0 && ws.readyState === ws.OPEN) {
        if (ws.bufferedAmount > MAX_OUTBOUND_BUFFER_BYTES) {
          schedulePump();
          break;
        }
        const line = queue.shift()!;
        try {
          ws.send(line);
        } catch {
          queue.unshift(line);
          break;
        }
      }
      draining = false;
    };
    const send = (line: string): void => {
      if (connClosed) return;
      if (
        queue.length >= OUTBOUND_QUEUE_LIMIT ||
        ws.bufferedAmount > MAX_OUTBOUND_BUFFER_BYTES
      ) {
        log(`[gateway] outbound queue full, dropping conn ${connId}`);
        kickConn(connId);
        return;
      }
      queue.push(line);
      pump();
    };
    const kick = (): void => {
      if (connClosed) return;
      connClosed = true;
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      try {
        ws.close(1000, "gateway stopped");
      } catch {
        /* ignore */
      }
    };
    conns.set(connId, { send, kick });

    let authed = false;
    let failCount = 0;
    const authTimer = setTimeout(() => {
      if (!authed) {
        send(JSON.stringify({ type: "error", errorText: "authentication timeout" }));
        kick();
      }
    }, AUTH_TIMEOUT_MS);
    authTimer.unref?.();

    ws.on("message", (data) => {
      if (connClosed) return;
      let v: Record<string, unknown>;
      try {
        const parsed = JSON.parse(textOfWsData(data));
        if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
          send(JSON.stringify({ type: "error", errorText: "invalid json" }));
          return;
        }
        v = parsed as Record<string, unknown>;
      } catch {
        send(JSON.stringify({ type: "error", errorText: "invalid json" }));
        return;
      }
      const mtype = typeof v.type === "string" ? v.type : "";

      if (shuttingDown) {
        send(JSON.stringify({ type: "error", errorText: "server is shutting down" }));
        return;
      }

      if (!authed) {
        if (authBlocked()) {
          send(
            JSON.stringify({
              type: "error",
              errorText: "too many authentication attempts; try again later",
            }),
          );
          kick();
          return;
        }
        let token: string;
        try {
          token = resolveToken();
        } catch (err) {
          send(
            JSON.stringify({
              type: "error",
              errorText: `authentication unavailable: ${err instanceof Error ? err.message : String(err)}`,
            }),
          );
          kick();
          return;
        }
        if (mtype === "pair") {
          const supplied = typeof v.code === "string" ? v.code : "";
          if (supplied.length > 0 && supplied === pairCode) {
            noteAuthSuccess();
            send(JSON.stringify({ type: "paired", token }));
            authed = true;
            authedTxs.set(connId, send);
          } else {
            failCount += 1;
            noteAuthFailure();
            send(
              JSON.stringify({
                type: "error",
                errorText: "invalid pairing code",
                attemptsLeft: MAX_PAIR_ATTEMPTS - failCount,
              }),
            );
          }
        } else if (mtype === "auth") {
          const supplied = typeof v.token === "string" ? v.token : "";
          if (supplied.length > 0 && supplied === token) {
            noteAuthSuccess();
            // accepted=true 声明网关支持 prompt 幂等去重
            send(JSON.stringify({ type: "authed", accepted: true }));
            authed = true;
            authedTxs.set(connId, send);
          } else {
            failCount += 1;
            noteAuthFailure();
            send(
              JSON.stringify({
                type: "error",
                errorText: "invalid token",
                attemptsLeft: MAX_PAIR_ATTEMPTS - failCount,
              }),
            );
          }
        } else {
          send(JSON.stringify({ type: "error", errorText: "unauthorized" }));
        }
        if (failCount >= MAX_PAIR_ATTEMPTS || authBlocked()) kick();
        return;
      }

      const reqId = typeof v.id === "string" ? v.id : null;
      if (isDenied(mtype, v)) {
        send(JSON.stringify(deniedFrame(reqId)));
        return;
      }

      if (mtype === "abort") {
        try {
          // 无 id 的急停：原样透传，不占路由
          const result = options.onClientLine(JSON.stringify(v));
          if (result && typeof (result as Promise<void>).then === "function") {
            void Promise.resolve(result).catch((e: unknown) => {
              send(JSON.stringify(errorFrame(reqId, e instanceof Error ? e.message : String(e))));
            });
          }
        } catch (e) {
          send(JSON.stringify(errorFrame(reqId, e instanceof Error ? e.message : String(e))));
        }
        return;
      }

      if (!reqId) {
        send(JSON.stringify({ type: "error", errorText: "missing id" }));
        return;
      }

      const isPrompt = mtype === "prompt";
      const promptKey = isPrompt ? promptDedupeKey(v, reqId) : "";
      if (isPrompt && seenPrompts.has(promptKey)) {
        send(acceptedFrame(reqId, true));
        return;
      }
      const promptEpochAtStart = promptEpoch;
      if (isPrompt) {
        const inflight = inflightPrompts.get(promptKey);
        if (inflight) {
          if (inflight.waiters.length < PROMPT_INFLIGHT_WAITERS_LIMIT) {
            inflight.waiters.push({ send, reqId });
          } else {
            send(JSON.stringify(errorFrame(reqId, "too many duplicate in-flight prompts")));
          }
          return;
        }
        if (inflightPrompts.size >= MAX_INFLIGHT_PROMPTS) {
          send(JSON.stringify(errorFrame(reqId, "too many in-flight prompts")));
          return;
        }
        inflightPrompts.set(promptKey, { connId, waiters: [] });
      }
      const sid = `gw-${connId}-${reqId}`;
      routes.set(sid, { connId, clientId: reqId, send });
      try {
        const result = options.onClientLine(JSON.stringify({ ...v, id: sid }));
        if (result && typeof (result as Promise<void>).then === "function") {
          void Promise.resolve(result)
            .then(() => {
              if (!isPrompt) return;
              if (routes.has(sid)) {
                rememberPrompt(promptKey);
                send(acceptedFrame(reqId));
                settleInflightPrompt(promptKey, { ok: true });
              } else {
                // onClientLine 已 resolve = 请求已交给 sidecar；即使原连接断开，
                // 只要网关没换代也落幂等账，避免重连重试导致同一 prompt 执行两次。
                if (promptEpochAtStart === promptEpoch) rememberPrompt(promptKey);
                settleInflightPrompt(promptKey, {
                  ok: false,
                  errorText: "prompt request closed before accepted",
                });
              }
            })
            .catch((e: unknown) => {
              if (routes.get(sid)?.clientId === reqId) routes.delete(sid);
              const errorText = e instanceof Error ? e.message : String(e);
              if (isPrompt) {
                settleInflightPrompt(promptKey, { ok: false, errorText });
              }
              send(JSON.stringify(errorFrame(reqId, errorText)));
            });
        } else if (isPrompt) {
          rememberPrompt(promptKey);
          settleInflightPrompt(promptKey, { ok: true });
          send(acceptedFrame(reqId));
        }
      } catch (e) {
        routes.delete(sid);
        const errorText = e instanceof Error ? e.message : String(e);
        if (isPrompt) settleInflightPrompt(promptKey, { ok: false, errorText });
        send(JSON.stringify(errorFrame(reqId, errorText)));
      }
    });

    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      connClosed = true;
      clearTimeout(authTimer);
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      for (const [sid, e] of [...routes]) if (e.connId === connId) routes.delete(sid);
      failInflightForConn(connId, "prompt connection closed before accepted");
      conns.delete(connId);
      authedTxs.delete(connId);
      connCount = Math.max(0, connCount - 1);
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  };

  const server = createServer((req, res) => serveStatic(req, res));
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
  server.on("upgrade", (req, socket, head) => {
    if (shuttingDown) {
      socket.destroy();
      return;
    }
    const path = (req.url ?? "").split("?")[0];
    if (path !== "/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => handleConn(ws));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) =>
      reject(new Error(`failed to bind ${options.host}:${options.port}: ${err.message}`)),
    );
    server.listen(options.port, options.host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    shuttingDown = true;
    closePromise = new Promise<void>((resolve) => {
      promptEpoch += 1;
      let settled = false;
      let forceClients: ReturnType<typeof setTimeout> | null = null;
      let deadline: ReturnType<typeof setTimeout> | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (forceClients) clearTimeout(forceClients);
        if (deadline) clearTimeout(deadline);
        resolve();
      };
      deadline = setTimeout(finish, 2000);
      deadline.unref?.();
      failAllInflightPrompts("gateway stopped");
      const closedLine = JSON.stringify({ type: "closed", reason: "gateway stopped" });
      for (const h of conns.values()) h.send(closedLine);
      for (const id of [...conns.keys()]) kickConn(id);
      routes.clear();
      seenPrompts.clear();
      inflightPrompts.clear();
      connCount = 0;
      // 先让 queued 的 closed 帧走完 close 握手；不要立刻 terminate，否则
      // 客户端只会看到异常断开，收不到服务端明确的关停原因。500ms 仍未
      // 关闭的连接再强收，避免恶意/卡死客户端拖住退出。
      forceClients = setTimeout(() => {
        for (const client of wss.clients) {
          try {
            client.terminate();
          } catch {
            /* ignore */
          }
        }
      }, 500);
      forceClients.unref?.();
      try {
        wss.close();
      } catch {
        /* ignore */
      }
      try {
        server.closeAllConnections?.();
      } catch {
        /* ignore */
      }
      try {
        server.close(() => finish());
      } catch {
        finish();
      }
    });
    return closePromise;
  };

  const info = (): AgentGatewayInfo => ({
    host: options.host,
    port,
    pairCode,
    webDir,
    allowAdmin,
    policy,
    connections: connCount,
  });

  return {
    port,
    get pairCode() {
      return pairCode;
    },
    handleAgentFrame,
    notifyTerminated: () => {
      promptEpoch += 1;
      failAllInflightPrompts("pi-agent terminated");
      const line = JSON.stringify({ type: "error", errorText: "pi-agent terminated" });
      routes.clear();
      seenPrompts.clear();
      inflightPrompts.clear();
      for (const h of conns.values()) h.send(line);
    },
    refreshPairCode: () => {
      pairCode = generatePairCode();
      return pairCode;
    },
    kickConnections: () => {
      for (const id of [...conns.keys()]) kickConn(id);
    },
    beginShutdown: () => {
      shuttingDown = true;
    },
    info,
    close,
  };
}

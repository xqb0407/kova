/**
 * KovaClient：runtime NDJSON 协议的薄客户端。
 * - transport 只负责搬行（stdio 子进程 / WebSocket 服务）；
 * - 本类只做请求 id 配对、prompt 流归类、通知分发与错误映射；
 * - 不保存第二份会话/队列/消息状态：快照/历史/pending 一律问 runtime。
 */
import {
  KOVA_AGENT_PROTOCOL_VERSION,
  type KovaAgentCapabilities,
} from "pi-protocol/agent-protocol";
import type { ClientTransport, TransportStatus } from "./transport";
import {
  classifyPromptChunk,
  PromptRun,
  type JsonFrame,
  type PromptEvent,
  type PromptResult,
} from "./prompt";

export type KovaClientOptions = {
  transport: ClientTransport;
  /** 管理命令默认超时（毫秒），默认 120000 */
  defaultTimeoutMs?: number;
  /** 无 id 自发通知的快捷订阅（也可用 onNotification） */
  onNotification?: (frame: JsonFrame) => void;
};

export type RequestOptions = { timeoutMs?: number };

export type SessionInfo = {
  sessionId: string;
  threadId: string;
  cwd?: string;
  projectId?: string;
  raw: JsonFrame;
};

export type CustomProviderInput = {
  name: string;
  baseUrl: string;
  apiKey?: string;
  api?: string;
  models: Array<{
    id: string;
    name?: string;
    contextWindow?: number;
    maxTokens?: number;
    reasoning?: boolean;
  }>;
  autoDiscover?: boolean;
  headers?: Record<string, string>;
  providerId?: string;
};

export type PromptInput = {
  sessionId: string;
  /** 缺省用 sessionId（Kova 多数场景 threadId === sessionId） */
  threadId?: string;
  cwd?: string;
  text: string;
  attachments?: Array<Record<string, unknown>>;
  steer?: boolean;
};

type PendingRequest = {
  resolve: (frame: JsonFrame) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
};

function errorWithFrame(message: string, frame: JsonFrame): Error {
  const err = new Error(message) as Error & { frame?: JsonFrame };
  err.frame = frame;
  return err;
}

export class KovaClient {
  private readonly transport: ClientTransport;
  private readonly defaultTimeoutMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly promptRuns = new Map<string, PromptRun>();
  private readonly notificationHandlers = new Set<(frame: JsonFrame) => void>();
  private readonly unsubscribeLine: () => void;
  private readonly unsubscribeClose: () => void;
  private unsubscribeStatus: (() => void) | null = null;
  private seq = 0;
  private closed = false;
  private transportConnected = false;
  private negotiatedVersion: number | null = null;
  private serverInfo: { name?: string; version?: string } | null = null;
  private negotiatedCapabilities: KovaAgentCapabilities | null = null;

  constructor(private readonly options: KovaClientOptions) {
    this.transport = options.transport;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000;
    if (options.onNotification) {
      this.notificationHandlers.add(options.onNotification);
    }
    this.unsubscribeLine = this.transport.onLine((line) => this.handleLine(line));
    this.unsubscribeClose = this.transport.onClose((reason) => {
      this.failAll(reason ?? "transport closed");
    });
    this.unsubscribeStatus =
      this.transport.onStatus?.((status) => {
        if (status.connected) {
          this.transportConnected = true;
          return;
        }
        const wasConnected = this.transportConnected;
        this.transportConnected = false;
        if (wasConnected) {
          // 连接断开：服务端上的在飞轮次可能仍在继续，但本次连接已收不到后续
          // chunk/交互卡；必须显式结算活动 prompt，让调用方 syncSession() 对齐。
          this.failActivePrompts("connection lost; call syncSession(sessionId) to recover");
        }
      }) ?? null;
  }

  /** 服务端协议版本（start() 握手后可用） */
  get protocolVersion(): number | null {
    return this.negotiatedVersion;
  }

  /** 服务端信息（start() 握手后可用） */
  get server(): { name?: string; version?: string } | null {
    return this.serverInfo;
  }

  /** 服务端能力声明（start() 握手后可用） */
  get capabilities(): KovaAgentCapabilities | null {
    return this.negotiatedCapabilities;
  }

  async start(): Promise<this> {
    await this.transport.start();
    this.transportConnected = true;
    const hello = await this.request(
      {
        type: "hello",
        protocolVersion: KOVA_AGENT_PROTOCOL_VERSION,
        clientInfo: { name: "kova-client", version: "0.0.1" },
      },
      { timeoutMs: 10_000 },
    );
    if (hello.type !== "hello" || typeof hello.protocolVersion !== "number") {
      throw new Error(
        "server did not answer the agent protocol hello handshake (is this a Kova runtime?)",
      );
    }
    const serverVersion = Math.trunc(hello.protocolVersion);
    if (serverVersion > KOVA_AGENT_PROTOCOL_VERSION) {
      throw new Error(
        `server agent protocol v${serverVersion} is newer than this client supports (v${KOVA_AGENT_PROTOCOL_VERSION})`,
      );
    }
    this.negotiatedVersion = serverVersion;
    this.serverInfo =
      hello.serverInfo && typeof hello.serverInfo === "object"
        ? (hello.serverInfo as { name?: string; version?: string })
        : null;
    this.negotiatedCapabilities =
      hello.capabilities && typeof hello.capabilities === "object"
        ? (hello.capabilities as KovaAgentCapabilities)
        : null;
    return this;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.transport.close();
    } finally {
      this.unsubscribeLine();
      this.unsubscribeClose();
      this.unsubscribeStatus?.();
      this.unsubscribeStatus = null;
      this.failAll("client closed");
    }
  }

  /** 订阅无 id 自发通知帧（sessions_changed / session_state / turn_changed 等） */
  onNotification(handler: (frame: JsonFrame) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  /** 订阅 transport 连接状态（WS 重连等）；stdio 等无状态 transport 返回空解除函数 */
  onStatus(handler: (status: TransportStatus) => void): () => void {
    return this.transport.onStatus?.(handler) ?? (() => undefined);
  }

  private nextId(prefix = "sdk"): string {
    this.seq += 1;
    return `${prefix}-${process.pid.toString(36)}-${Date.now().toString(36)}-${this.seq}`;
  }

  private failActivePrompts(reason: string): void {
    for (const [id, run] of this.promptRuns) {
      this.promptRuns.delete(id);
      run.fail(reason);
    }
  }

  private failAll(reason: string): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error(`${entry.method} failed: ${reason}`));
    }
    this.failActivePrompts(reason);
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const frame = parsed as JsonFrame;
    const id = typeof frame.id === "string" ? frame.id : null;

    if (id) {
      if ("chunk" in frame) {
        const run = this.promptRuns.get(id);
        if (run) {
          const event = classifyPromptChunk((frame.chunk ?? {}) as JsonFrame);
          run.push(event);
          if (event.type === "finish" || event.type === "error") {
            this.promptRuns.delete(id);
          }
        }
        return;
      }
      if (frame.type === "accepted") {
        // 网关对重复 prompt requestId 去重时只回 accepted(duplicate:true) 且不再转发/推流；
        // 结算本次 PromptRun，避免调用方 await final 永久挂起。
        if (frame.duplicate === true) {
          const run = this.promptRuns.get(id);
          if (run) {
            this.promptRuns.delete(id);
            run.fail(
              "prompt was already accepted by the server (duplicate requestId); call syncSession(sessionId) to recover",
            );
          }
        }
        return;
      }
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        if (frame.type === "error") {
          pending.reject(
            errorWithFrame(String(frame.errorText ?? `${pending.method} failed`), frame),
          );
        } else {
          pending.resolve(frame);
        }
        return;
      }
      const run = this.promptRuns.get(id);
      if (run) {
        if (frame.type === "error") {
          this.promptRuns.delete(id);
          run.fail(String(frame.errorText ?? "prompt failed"));
        }
        return;
      }
      return;
    }

    for (const handler of [...this.notificationHandlers]) {
      try {
        handler(frame);
      } catch {
        /* 回调异常不影响读循环 */
      }
    }
  }

  /** 发送任意协议命令并等待同 id 的非 chunk 响应帧 */
  request<T extends JsonFrame = JsonFrame>(
    payload: Record<string, unknown>,
    options: RequestOptions = {},
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("client is closed"));
    const id =
      typeof payload.id === "string" && payload.id.length > 0 ? payload.id : this.nextId();
    const method = typeof payload.type === "string" ? payload.type : "request";
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        // 超时后如果帧还躺在 transport 的发送队列里，重连时不能再补发：
        // new_session/delete_session 等是非幂等命令，补发等于超时后仍执行一次。
        this.transport.cancelQueued?.(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (frame) => resolve(frame as T),
        reject,
        timer,
        method,
      });
      try {
        this.transport.send(JSON.stringify({ ...payload, id }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.transport.cancelQueued?.(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  ping(timeoutMs = 10_000): Promise<JsonFrame> {
    return this.request({ type: "ping" }, { timeoutMs });
  }

  async addCustomProvider(input: CustomProviderInput): Promise<{ provider: string; raw: JsonFrame }> {
    const frame = await this.request({
      type: "add_custom_provider",
      ...input,
    });
    return { provider: String(frame.provider ?? ""), raw: frame };
  }

  async setModel(input: {
    provider: string;
    modelId: string;
    sessionId?: string;
    rememberAsLastUsed?: boolean;
  }): Promise<JsonFrame> {
    return this.request({ type: "set_model", ...input });
  }

  async setMode(input: {
    threadId: string;
    sessionId?: string;
    mode: "agent" | "plan" | "ask" | "goal" | string;
    approvalLevel?: string;
  }): Promise<JsonFrame> {
    return this.request({ type: "set_mode", ...input });
  }

  async createSession(input: {
    cwd?: string;
    threadId?: string;
    projectId?: string;
    model?: { provider: string; modelId: string };
    systemPrompt?: string;
  } = {}): Promise<SessionInfo> {
    const threadId =
      input.threadId ?? `sdk-${Date.now().toString(36)}-${(++this.seq).toString(36)}`;
    const frame = await this.request({
      type: "new_session",
      threadId,
      ...input,
    });
    const sessionId = String(frame.sessionId ?? "");
    if (!sessionId) throw errorWithFrame("new_session returned no sessionId", frame);
    return {
      sessionId,
      threadId: String(frame.threadId ?? threadId),
      cwd: typeof frame.cwd === "string" ? frame.cwd : undefined,
      projectId: typeof frame.projectId === "string" ? frame.projectId : undefined,
      raw: frame,
    };
  }

  async listSessions(
    params: {
      includeSide?: boolean;
      workspacePath?: string | null;
      hasUnread?: boolean;
      updatedAfter?: number;
      includeSessionIds?: string[];
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<{
    sessions: JsonFrame[];
    nextOffset?: number;
    raw: JsonFrame;
  }> {
    const frame = await this.request({ type: "list_sessions", ...params });
    return {
      sessions: Array.isArray(frame.sessions) ? (frame.sessions as JsonFrame[]) : [],
      ...(typeof frame.nextOffset === "number" ? { nextOffset: frame.nextOffset } : {}),
      raw: frame,
    };
  }

  async getSnapshot(sessionId: string): Promise<JsonFrame> {
    return this.request({ type: "thread_snapshot", sessionId });
  }

  async getHistory(input: {
    sessionId: string;
    tail?: number;
    beforeSeq?: number;
  }): Promise<JsonFrame> {
    return this.request({ type: "get_history", ...input });
  }

  async listPending(input: { sessionId?: string; threadId?: string }): Promise<JsonFrame> {
    return this.request({ type: "list_pending", ...input });
  }

  /**
   * 断线重连后的对齐入口：一次拉取会话快照、历史窗与挂起交互。
   * SDK 不保存第二份会话状态，调用方据此重建界面/继续处理审批与提问。
   */
  async syncSession(
    sessionId: string,
    options: { historyTail?: number } = {},
  ): Promise<{
    snapshot: JsonFrame;
    history: JsonFrame;
    pending: JsonFrame;
  }> {
    const [snapshot, history, pending] = await Promise.all([
      this.getSnapshot(sessionId),
      this.getHistory({
        sessionId,
        ...(options.historyTail !== undefined ? { tail: options.historyTail } : {}),
      }),
      this.listPending({ sessionId }),
    ]);
    return { snapshot, history, pending };
  }

  /**
   * 发起一轮 prompt，返回流式句柄。requestId 可显式传入（断线重发/幂等）；
   * 缺省自动生成。
   */
  prompt(input: PromptInput, options: { requestId?: string } = {}): PromptRun {
    if (this.closed) throw new Error("client is closed");
    const requestId = options.requestId ?? this.nextId("prompt");
    if (this.promptRuns.has(requestId)) {
      throw new Error(`prompt requestId is already active: ${requestId}`);
    }
    const run = new PromptRun(requestId);
    this.promptRuns.set(requestId, run);
    const payload: Record<string, unknown> = {
      type: "prompt",
      id: requestId,
      threadId: input.threadId ?? input.sessionId,
      sessionId: input.sessionId,
      text: input.text,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.attachments ? { attachments: input.attachments } : {}),
      ...(input.steer ? { steer: true } : {}),
    };
    try {
      this.transport.send(JSON.stringify(payload));
    } catch (err) {
      this.promptRuns.delete(requestId);
      run.fail(err instanceof Error ? err.message : String(err));
    }
    return run;
  }

  async confirmTool(input: {
    approvalId: string;
    approved: boolean;
    threadId?: string;
    sessionId?: string;
    remember?: boolean;
    rememberScope?: "session" | "project" | "user" | string;
    reason?: string;
  }): Promise<JsonFrame> {
    return this.request({
      type: "tool_confirm",
      threadId: input.threadId,
      ...input,
    });
  }

  async answerQuestion(input: {
    questionId: string;
    answers?: Array<Record<string, unknown>>;
    cancelled?: boolean;
  }): Promise<JsonFrame> {
    return this.request({
      type: "question_answer",
      questionId: input.questionId,
      ...(input.answers ? { answers: input.answers } : {}),
      ...(input.cancelled ? { cancelled: true } : {}),
    });
  }

  /** 急停：无应答帧，和 runtime 的 abort 语义一致 */
  abort(input: { threadId?: string; discardQueue?: boolean } = {}): void {
    if (this.closed) return;
    const payload: Record<string, unknown> = { type: "abort" };
    if (input.threadId) payload.threadId = input.threadId;
    if (input.discardQueue) payload.discardQueue = true;
    this.transport.send(JSON.stringify(payload));
  }
}

export type { PromptEvent, PromptResult };

/**
 * WebSocket transport：连接 `kova-worker --serve` / 现有远程网关。
 * 握手与 `apps/desktop/lib/pi/pi-ws-channel.ts` 保持一致：
 *   连接后先发 {"type":"auth","token"}（或 {"type":"pair","code"}），
 *   收到 {"type":"authed"} / {"type":"paired"} 后进入 NDJSON 透传态。
 * 断线时自动指数退避重连；重连期间 `send()` 的帧进入有界队列，认证后补发。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket, { type RawData } from "ws";
import type { ClientTransport, TransportStatus } from "./transport";

export type WsTransportOptions = {
  /** ws://host:port/ws 或 wss://... */
  url: string;
  /** 长效 token（优先于 tokenFile/dataDir） */
  token?: string;
  /** token 文件路径；缺省配合 dataDir 读 <dataDir>/server/token */
  tokenFile?: string;
  /** 从 <dataDir>/server/token 读 token */
  dataDir?: string;
  /** 或用 6 位配对码换取 token（首次配对；成功后记住 token） */
  pairCode?: string;
  /** 是否自动重连，默认 true */
  reconnect?: boolean;
  /** 最大重连次数，默认 8 */
  maxReconnectAttempts?: number;
  /** 首次连接/鉴权超时（毫秒），默认 15000 */
  timeoutMs?: number;
};

const QUERY_QUEUE_LIMIT = 512;
const RECONNECT_BASE_MS = 400;
const RECONNECT_MAX_MS = 5000;
const KEEPALIVE_MS = 20_000;
const PONG_TIMEOUT_MS = 60_000;

function resolveToken(options: WsTransportOptions): string | undefined {
  if (options.token && options.token.trim().length > 0) return options.token.trim();
  const file = options.tokenFile ?? (options.dataDir ? join(options.dataDir, "server", "token") : null);
  if (file && existsSync(file)) {
    try {
      const value = readFileSync(file, "utf8").trim();
      if (value.length > 0) return value;
    } catch {
      /* 读不到则走配对码 */
    }
  }
  return undefined;
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

export class WsTransport implements ClientTransport {
  private ws: WebSocket | null = null;
  private token: string | undefined;
  private lineHandlers = new Set<(line: string) => void>();
  private closeHandlers = new Set<(reason?: string) => void>();
  private statusHandlers = new Set<(status: TransportStatus) => void>();
  private queue: string[] = [];
  private authed = false;
  private started = false;
  private closedByUser = false;
  private connecting = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastPong = 0;
  private lastStatus: TransportStatus = { connected: false };

  constructor(private readonly options: WsTransportOptions) {
    this.token = resolveToken(options);
  }

  onLine(handler: (line: string) => void): () => void {
    this.lineHandlers.add(handler);
    return () => this.lineHandlers.delete(handler);
  }

  onClose(handler: (reason?: string) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  onStatus(handler: (status: TransportStatus) => void): () => void {
    this.statusHandlers.add(handler);
    // 立即回放最近一次状态
    try {
      handler(this.lastStatus);
    } catch {
      /* ignore */
    }
    return () => this.statusHandlers.delete(handler);
  }

  /** 当前已知 token（配对后可能更新） */
  currentToken(): string | undefined {
    return this.token;
  }

  status(): TransportStatus {
    return this.lastStatus;
  }

  private emitLine(line: string): void {
    for (const handler of [...this.lineHandlers]) {
      try {
        handler(line);
      } catch {
        /* ignore */
      }
    }
  }

  private emitStatus(status: TransportStatus): void {
    this.lastStatus = status;
    for (const handler of [...this.statusHandlers]) {
      try {
        handler(status);
      } catch {
        /* ignore */
      }
    }
  }

  private emitClose(reason?: string): void {
    for (const handler of [...this.closeHandlers]) {
      try {
        handler(reason);
      } catch {
        /* ignore */
      }
    }
  }

  start(): Promise<void> {
    if (this.started) return Promise.resolve();
    this.started = true;
    return this.connect(false).catch((err) => {
      // 首次连接/鉴权失败后允许调用方重试 start()
      this.started = false;
      throw err;
    });
  }

  private connect(isReconnect: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.closedByUser) {
        reject(new Error("transport closed"));
        return;
      }
      if (this.connecting) {
        reject(new Error("already connecting"));
        return;
      }
      this.connecting = true;
      let settled = false;
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.options.url);
      } catch (err) {
        this.connecting = false;
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      this.ws = ws;
      const timeoutMs = this.options.timeoutMs ?? 15_000;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.connecting = false;
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        reject(new Error(`WebSocket auth timed out after ${timeoutMs}ms (${this.options.url})`));
      }, timeoutMs);
      timer.unref?.();

      const cleanupHandshake = (): void => {
        clearTimeout(timer);
        this.connecting = false;
      };

      ws.on("open", () => {
        try {
          if (this.token) {
            ws.send(JSON.stringify({ type: "auth", token: this.token }));
          } else if (this.options.pairCode) {
            ws.send(JSON.stringify({ type: "pair", code: this.options.pairCode }));
          } else {
            cleanupHandshake();
            if (!settled) {
              settled = true;
              reject(
                new Error(
                  "no token or pairCode for kova server; pass token/tokenFile/dataDir or pairCode",
                ),
              );
            }
            try {
              ws.close();
            } catch {
              /* ignore */
            }
          }
        } catch (err) {
          cleanupHandshake();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });

      ws.on("message", (data) => {
        const raw = rawDataToString(data);
        // 一条 WS 消息通常就是一帧 JSON（可能不带换行）；兼容带换行的多帧输入
        for (const line of raw.split("\n")) {
          if (line.trim().length === 0) continue;
          let frame: Record<string, unknown>;
          try {
            const parsed = JSON.parse(line);
            if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
            frame = parsed as Record<string, unknown>;
          } catch {
            continue;
          }
          if (!this.authed) {
            if (frame.type === "authed") {
              this.authed = true;
              this.reconnectAttempt = 0;
              cleanupHandshake();
              this.startHeartbeat(ws);
              this.emitStatus({ connected: true });
              this.flushQueue();
              if (!settled) {
                settled = true;
                resolve();
              }
              continue;
            }
            if (frame.type === "paired") {
              if (typeof frame.token === "string" && frame.token.length > 0) {
                this.token = frame.token;
              }
              this.authed = true;
              this.reconnectAttempt = 0;
              cleanupHandshake();
              this.startHeartbeat(ws);
              this.emitStatus({ connected: true });
              this.flushQueue();
              if (!settled) {
                settled = true;
                resolve();
              }
              continue;
            }
            if (frame.type === "error") {
              const message = String(frame.errorText ?? "authentication failed");
              cleanupHandshake();
              if (!settled) {
                settled = true;
                reject(new Error(message));
              }
              try {
                ws.close();
              } catch {
                /* ignore */
              }
              continue;
            }
            // 未知握手帧：忽略
            continue;
          }
          this.emitLine(line);
        }
      });

      ws.on("pong", () => {
        this.lastPong = Date.now();
      });

      ws.on("error", (err) => {
        if (!this.authed) {
          cleanupHandshake();
          if (!isReconnect && !settled) {
            settled = true;
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
        // close 事件随后到达，由 onClose 负责重连/收尾
      });

      ws.on("close", (code, reasonBuf) => {
        if (ws !== this.ws) return;
        cleanupHandshake();
        this.stopHeartbeat();
        this.ws = null;
        const wasAuthed = this.authed;
        this.authed = false;
        const reasonText = `closed (${code}${reasonBuf.length ? `: ${reasonBuf.toString()}` : ""})`;
        if (this.closedByUser) {
          this.emitStatus({ connected: false });
          this.emitClose("closed by client");
          return;
        }
        if (wasAuthed) {
          this.emitStatus({ connected: false, error: "reconnecting..." });
          this.scheduleReconnect();
          return;
        }
        if (isReconnect) {
          // 重连尝试在鉴权前失败：继续退避重试，直到上限
          this.emitStatus({ connected: false, error: "reconnecting..." });
          this.scheduleReconnect();
          return;
        }
        if (!settled) {
          // 首次连接在鉴权前关闭：start() 失败，不自动重连
          settled = true;
          reject(new Error(`WebSocket closed before auth: ${reasonText}`));
        }
        this.emitStatus({ connected: false, error: reasonText });
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || this.options.reconnect === false) {
      this.emitStatus({ connected: false, error: "connection closed" });
      this.emitClose("connection closed");
      return;
    }
    if (this.reconnectTimer) return;
    const max = this.options.maxReconnectAttempts ?? 8;
    if (this.reconnectAttempt >= max) {
      this.emitStatus({ connected: false, error: "reconnect failed" });
      this.emitClose("reconnect failed");
      return;
    }
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.reconnectAttempt, RECONNECT_MAX_MS);
    this.reconnectAttempt += 1;
    this.emitStatus({ connected: false, error: "reconnecting..." });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closedByUser) return;
      this.connect(true).catch(() => {
        // 未建立连接就抛错（例如 URL 非法）时不会触发 close 事件，这里补一次退避调度；
        // 若 close 事件已经调度过，scheduleReconnect 的 reconnectTimer 守卫会去重。
        if (!this.closedByUser) this.scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private flushQueue(): void {
    if (this.queue.length === 0) return;
    const pending = this.queue;
    this.queue = [];
    const ws = this.ws;
    if (!ws) return;
    for (let i = 0; i < pending.length; i++) {
      try {
        ws.send(pending[i]!);
      } catch {
        // 发送失败：当前帧与剩余帧都放回队首，保持顺序等待下次重连
        this.queue = pending.slice(i).concat(this.queue);
        break;
      }
    }
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    this.lastPong = Date.now();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastPong > PONG_TIMEOUT_MS) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        return;
      }
      try {
        ws.ping();
      } catch {
        /* ignore */
      }
    }, KEEPALIVE_MS);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /** 取消尚未发出的排队帧：请求超时后避免重连补发非幂等命令 */
  cancelQueued(id: string): boolean {
    const before = this.queue.length;
    this.queue = this.queue.filter((line) => {
      try {
        const frame = JSON.parse(line) as { id?: unknown };
        return frame?.id !== id;
      } catch {
        return true;
      }
    });
    return this.queue.length !== before;
  }

  send(line: string): void {
    if (!this.started || this.closedByUser) {
      throw new Error("ws transport is not started");
    }
    const ws = this.ws;
    if (this.authed && ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(line);
        return;
      } catch {
        // readyState 检查与 send 之间连接可能刚断开：退回队列等重连补发
      }
    }
    if (this.queue.length >= QUERY_QUEUE_LIMIT) {
      throw new Error("ws transport queue is full");
    }
    this.queue.push(line);
  }

  async close(): Promise<void> {
    if (this.closedByUser) return;
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    this.authed = false;
    this.queue = [];
    this.emitStatus({ connected: false });
    if (!ws) {
      this.emitClose("closed by client");
      return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      ws.once("close", finish);
      try {
        ws.close();
      } catch {
        finish();
      }
      timer = setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        finish();
      }, 1500);
      timer.unref?.();
    });
    this.emitClose("closed by client");
  }
}

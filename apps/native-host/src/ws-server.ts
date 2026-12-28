/**
 * native-host 本地 WebSocket 桥。
 *
 * 客户端（GPUI 原生端）只需实现下面这一种 JSON 协议，就能驱动完整的桌面后端：
 *
 * 连接鉴权（三选一）：
 *   1. 请求头 `Authorization: Bearer <token>`
 *   2. URL query `?token=<token>`
 *   3. WebSocket 子协议 `kova.token.<token>`
 *
 * 连接后：
 *   C→S {"type":"hello","label":"main","clientInfo":{"name":"kova-gpui","version":"0.1"}}
 *   S→C {"type":"hello","label":"main","appVersion":"1.3.x","platform":"darwin"}
 *
 *   调任意桌面命令（与 Electron window.kovaHost.invoke 完全同契约）：
 *   C→S {"type":"invoke","reqId":"r1","cmd":"kv_get","args":{"key":"..."}}
 *   S→C {"type":"invoke_result","reqId":"r1","ok":true,"value":...}
 *
 *   事件 / Channel（与 preload eventsOn / channelsOn 收到的载荷完全一致）：
 *   S→C {"type":"ipc","channel":"kova-event","args":[{"event":"pi-chunk-batch","payload":[...]}]}
 *   S→C {"type":"ipc","channel":"kova-channel","args":[{"id":"ch-...","data":...}]}
 *   （其余 channel 如菜单/快捷键消息也原样经 channel/args 转发）
 *
 *   后端向客户端发起的 UI 交互请求（文件选择框、消息框、窗口最小化/焦点等）：
 *   S→C {"type":"ui_request","uiReqId":"u1","kind":"dialog_open","payload":{...}}
 *   C→S {"type":"ui_reply","uiReqId":"u1","value":{...}}
 *
 *   关闭后端（走与桌面版 quitImmediately 相同的优雅收尾链，停掉 sidecar / PTY / automation 后退出）：
 *   C→S {"type":"quit_app","reqId":"...","relaunch":false}
 *   S→C {"type":"invoke_result","reqId":"...","ok":true,"value":null}
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { __nativeBridge, __createVirtualWindow, type NativeWindow } from "./electron-shim";

export type NativeWsServerOptions = {
  dataDir: string;
  appVersion: string;
  /** 默认 127.0.0.1:0（随机端口） */
  port?: number;
  /** 默认读/建 <dataDir>/native-host/token（0600） */
  token?: string;
  onQuitRequested: (relaunch: boolean) => void;
  log?: (msg: string) => void;
};

export type NativeWsServer = {
  port: number;
  token: string;
  clientCount(): number;
  close(): Promise<void>;
};

type ClientConn = {
  socket: WebSocket;
  win: NativeWindow;
  label: string;
  ready: boolean;
  authed: boolean;
  pendingUi: Map<string, { resolve: (v: unknown) => void; timer: NodeJS.Timeout }>;
};

function atomicWriteFile(path: string, content: string, mode = 0o600): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, content, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

function loadOrCreateToken(nativeDir: string, explicit?: string): string {
  if (explicit && explicit.length >= 16) return explicit;
  mkdirSync(nativeDir, { recursive: true, mode: 0o700 });
  const tokenFile = join(nativeDir, "token");
  if (existsSync(tokenFile)) {
    const existing = readFileSync(tokenFile, "utf8").trim();
    if (existing.length >= 16) return existing;
  }
  const token = randomBytes(32).toString("hex");
  atomicWriteFile(tokenFile, token, 0o600);
  return token;
}

function extractToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  try {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const q = u.searchParams.get("token");
    if (q) return q;
  } catch {
    /* ignore */
  }
  const proto = req.headers["sec-websocket-protocol"];
  const list = Array.isArray(proto) ? proto : typeof proto === "string" ? proto.split(",") : [];
  for (const raw of list) {
    const item = raw.trim();
    if (item.startsWith("kova.token.")) return item.slice("kova.token.".length);
  }
  return null;
}

export async function startNativeWsServer(opts: NativeWsServerOptions): Promise<NativeWsServer> {
  const log = opts.log ?? (() => {});
  const nativeDir = join(opts.dataDir, "native-host");
  mkdirSync(nativeDir, { recursive: true, mode: 0o700 });
  const token = loadOrCreateToken(nativeDir, opts.token ?? process.env.KOVA_NATIVE_TOKEN);

  const clients = new Set<ClientConn>();
  const connsByWindow = new Map<NativeWindow, ClientConn>();
  let uiSeq = 1;

  function safeSend(socket: WebSocket, obj: unknown): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(obj));
    }
  }

  function pickUiTarget(win: NativeWindow | null): ClientConn | null {
    if (win) {
      const direct = connsByWindow.get(win);
      if (direct && direct.socket.readyState === WebSocket.OPEN) return direct;
    }
    const readyMain = [...clients].find((c) => c.ready && c.label === "main" && c.socket.readyState === WebSocket.OPEN);
    if (readyMain) return readyMain;
    return [...clients].find((c) => c.socket.readyState === WebSocket.OPEN) ?? null;
  }

  function uiRequest(
    win: NativeWindow | null,
    kind: string,
    payload: unknown,
    timeoutMs = 30_000,
  ): Promise<unknown> {
    const target = pickUiTarget(win);
    if (!target) {
      return Promise.resolve(
        kind.startsWith("dialog_open") ? { canceled: true, filePaths: [] }
        : kind.startsWith("dialog_save") ? { canceled: true }
        : undefined,
      );
    }
    const uiReqId = `u${uiSeq++}-${randomBytes(3).toString("hex")}`;
    return new Promise<unknown>((resolve) => {
      const timer = setTimeout(() => {
        target.pendingUi.delete(uiReqId);
        resolve(kind.startsWith("dialog") ? { canceled: true } : undefined);
      }, timeoutMs);
      timer.unref?.();
      target.pendingUi.set(uiReqId, { resolve, timer });
      safeSend(target.socket, { type: "ui_request", uiReqId, kind, payload });
    });
  }

  // 配置 electron-shim 的出站通道（一旦配置，所有 BrowserWindow 广播都流向对应 WS 客户端）
  const { __configureElectronShim } = await import("./electron-shim");
  __configureElectronShim({
    sendToWindow(win, channel, args) {
      const conn = connsByWindow.get(win);
      if (!conn) return;
      safeSend(conn.socket, { type: "ipc", channel, args });
    },
    uiRequest,
  });

  // 注册 ipc.ts 的窗口标签表（让 getWindow("main") / focusMainWindow() 对虚拟窗口生效）
  const ipcModule = await import("../../electron/main/ipc");

  async function handleMessage(conn: ClientConn, raw: string): Promise<void> {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      safeSend(conn.socket, { type: "error", errorText: "invalid JSON frame" });
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (!conn.authed) {
      if (msg.type === "auth" && msg.token === token) {
        conn.authed = true;
        safeSend(conn.socket, { type: "authed", accepted: true });
        if (msg.label) bindLabel(conn, String(msg.label));
        return;
      }
      safeSend(conn.socket, { type: "authed", accepted: false, errorText: "invalid token" });
      conn.socket.close(4001, "unauthorized");
      return;
    }

    switch (msg.type) {
      case "auth":
        safeSend(conn.socket, { type: "authed", accepted: true });
        if (msg.label) bindLabel(conn, String(msg.label));
        return;
      case "ping":
        safeSend(conn.socket, { type: "pong", id: msg.id ?? null });
        return;
      case "hello": {
        if (msg.label) bindLabel(conn, String(msg.label));
        conn.ready = true;
        safeSend(conn.socket, {
          type: "hello",
          label: conn.label,
          appVersion: opts.appVersion,
          platform: process.platform,
          pid: process.pid,
          capabilities: {
            invoke: true,
            events: true,
            channels: true,
            uiRequests: true,
            labelWindows: true,
          },
        });
        return;
      }
      case "ui_reply": {
        const uiReqId = String(msg.uiReqId ?? "");
        const pending = conn.pendingUi.get(uiReqId);
        if (pending) {
          conn.pendingUi.delete(uiReqId);
          clearTimeout(pending.timer);
          pending.resolve(msg.value);
        }
        return;
      }
      case "quit_app": {
        const reqId = msg.reqId ? String(msg.reqId) : null;
        if (reqId) safeSend(conn.socket, { type: "invoke_result", reqId, ok: true, value: null });
        log("[native-ws] quit_app requested by client");
        setTimeout(() => opts.onQuitRequested(Boolean(msg.relaunch)), 20);
        return;
      }
      case "invoke": {
        const reqId = msg.reqId != null ? String(msg.reqId) : "";
        const cmd = String(msg.cmd ?? "");
        const args = (msg.args && typeof msg.args === "object" ? msg.args : {}) as Record<string, unknown>;
        if (!reqId || !cmd) {
          if (reqId) safeSend(conn.socket, { type: "invoke_result", reqId, ok: false, error: "missing reqId or cmd" });
          return;
        }
        try {
          if (cmd === "__native_ping_backend") {
            safeSend(conn.socket, {
              type: "invoke_result",
              reqId,
              ok: true,
              value: { ok: true, pid: process.pid, appVersion: opts.appVersion, clients: clients.size },
            });
            return;
          }
          const res = await __nativeBridge.dispatchIpc("kova-invoke", { sender: conn.win.webContents }, { cmd, args });
          safeSend(conn.socket, {
            type: "invoke_result",
            reqId,
            ok: Boolean(res?.ok),
            value: res?.value ?? null,
            ...(res?.ok ? {} : { error: String(res?.error ?? "command failed") }),
          });
        } catch (err: any) {
          safeSend(conn.socket, {
            type: "invoke_result",
            reqId,
            ok: false,
            error: String(err?.message ?? err),
          });
        }
        return;
      }
      default:
        // 兼容前端直接发 kova-invoke 形状的调用
        if (msg.cmd) {
          const reqId = String(msg.reqId ?? msg.id ?? "");
          try {
            const res = await __nativeBridge.dispatchIpc(
              "kova-invoke",
              { sender: conn.win.webContents },
              { cmd: String(msg.cmd), args: msg.args ?? {} },
            );
            if (reqId) safeSend(conn.socket, { type: "invoke_result", reqId, ...res });
          } catch (err: any) {
            if (reqId) safeSend(conn.socket, { type: "invoke_result", reqId, ok: false, error: String(err?.message ?? err) });
          }
        }
    }
  }

  function bindLabel(conn: ClientConn, label: string): void {
    if (conn.label === label && (label !== "main" || (ipcModule.getWindow("main") as unknown) === conn.win)) return;
    conn.label = label;
    conn.win.label = label;
    ipcModule.trackWindow(label, conn.win as never);
  }

  const server: Server = createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, name: "kova-native-host", clients: clients.size, pid: process.pid }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({
    server,
    handleProtocols(protocols) {
      for (const p of protocols) {
        if (p.startsWith("kova.token.")) return p;
      }
      return false;
    },
  });

  wss.on("connection", (socket: WebSocket, req: IncomingMessage) => {
    const tok = extractToken(req);
    const preAuthed = tok === token;
    const urlLabel = (() => {
      try {
        return new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("label");
      } catch {
        return null;
      }
    })();

    const win = __createVirtualWindow({ label: urlLabel || "main" });
    const conn: ClientConn = {
      socket,
      win,
      label: urlLabel || "main",
      ready: false,
      authed: preAuthed,
      pendingUi: new Map(),
    };
    clients.add(conn);
    connsByWindow.set(win, conn);
    if (preAuthed) {
      bindLabel(conn, conn.label);
      safeSend(socket, { type: "authed", accepted: true });
    }

    socket.on("message", (data) => {
      const text = typeof data === "string" ? data : Buffer.from(data as Buffer).toString("utf8");
      void handleMessage(conn, text);
    });

    socket.on("close", () => {
      for (const [, p] of conn.pendingUi) {
        clearTimeout(p.timer);
        p.resolve(undefined);
      }
      conn.pendingUi.clear();
      clients.delete(conn);
      connsByWindow.delete(win);
      if (!win.isDestroyed()) win.destroy();
    });

    socket.on("error", () => {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error) => reject(err);
    server.once("error", onErr);
    server.listen(opts.port ?? 0, "127.0.0.1", () => {
      server.off("error", onErr);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const tokenFile = join(nativeDir, "token");
  // 持久化当前 endpoint 信息供 GPUI 端发现（原子写；退出时若仍是自己则清理）
  const endpointFile = join(nativeDir, "endpoint.json");
  atomicWriteFile(
    endpointFile,
    JSON.stringify(
      {
        event: "native-host-listening",
        pid: process.pid,
        host: "127.0.0.1",
        port,
        wsUrl: `ws://127.0.0.1:${port}`,
        tokenFile,
        dataDir: opts.dataDir,
        appVersion: opts.appVersion,
      },
      null,
      2,
    ),
    0o600,
  );

  return {
    port,
    token,
    clientCount: () => clients.size,
    async close(): Promise<void> {
      for (const c of clients) {
        try {
          c.socket.close(1001, "host shutting down");
        } catch {
          /* ignore */
        }
      }
      clients.clear();
      connsByWindow.clear();
      await new Promise<void>((resolve) => {
        wss.close(() => server.close(() => resolve()));
        // 防止底层 close 回调卡住
        setTimeout(resolve, 1000).unref?.();
      });
    },
  };
}

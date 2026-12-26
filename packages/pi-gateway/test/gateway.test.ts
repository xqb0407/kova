/**
 * pi-gateway 协议单测：pair/auth、id 重写与还原、prompt 幂等、通知白名单广播、
 * 桌面管理面拒绝、allowlist 策略、全程认证限速、healthz 与静态回退。
 * 不起真实 runtime：用 fake onClientLine 捕获转发帧、用 handleAgentFrame 喂回帧。
 */
import { describe, expect, test } from "bun:test";
import WebSocket, { type RawData } from "ws";
import { startAgentGateway, type AgentGateway } from "../src/index";

type Msg = Record<string, any>;

function nextMessage(ws: WebSocket, timeoutMs = 5000): Promise<Msg> {
  return new Promise<Msg>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error("timed out waiting for ws message"));
    }, timeoutMs);
    const onMessage = (data: RawData) => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      try {
        resolve(JSON.parse(String(data)) as Msg);
      } catch (err) {
        reject(err);
      }
    };
    ws.on("message", onMessage);
  });
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timeout: ${label}`)), ms)),
  ]);
}

function collectMessages(ws: WebSocket, count: number, timeoutMs = 5000): Promise<Msg[]> {
  return new Promise<Msg[]>((resolve, reject) => {
    const out: Msg[] = [];
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMessage);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for ${count} ws messages (got ${out.length})`));
    }, timeoutMs);
    const onMessage = (data: RawData) => {
      try {
        out.push(JSON.parse(String(data)) as Msg);
      } catch (err) {
        cleanup();
        reject(err);
        return;
      }
      if (out.length >= count) {
        cleanup();
        resolve(out);
      }
    };
    ws.on("message", onMessage);
  });
}

async function connect(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return ws;
}

async function auth(ws: WebSocket, token: string): Promise<Msg> {
  ws.send(JSON.stringify({ type: "auth", token }));
  return nextMessage(ws);
}

describe("agent gateway", () => {
  test("auth/pair 握手、id 路由、幂等、广播与拒绝面", async () => {
    const forwarded: Array<Record<string, any>> = [];
    const gateway: AgentGateway = await startAgentGateway({
      host: "127.0.0.1",
      port: 0,
      token: "secret-token",
      onClientLine: (line) => {
        forwarded.push(JSON.parse(line) as Record<string, any>);
      },
      log: () => undefined,
    });
    const url = `ws://127.0.0.1:${gateway.port}/ws`;
    const ws = await connect(url);
    try {
      // 未认证前命令被拒
      ws.send(JSON.stringify({ type: "ping", id: "p0" }));
      const unauth = await nextMessage(ws);
      expect(unauth.type).toBe("error");
      expect(unauth.errorText).toBe("unauthorized");

      // 错误 token 被拒，次数有限
      ws.send(JSON.stringify({ type: "auth", token: "wrong" }));
      const bad = await nextMessage(ws);
      expect(bad.errorText).toBe("invalid token");
      expect(bad.attemptsLeft).toBe(4);

      // 正确 token
      const ok = await auth(ws, "secret-token");
      expect(ok).toMatchObject({ type: "authed", accepted: true });

      // 命令转发：id 被重写为 gw-<conn>-<clientId>
      ws.send(JSON.stringify({ type: "new_session", id: "c1", cwd: "/tmp" }));
      await withTimeout(
        (async () => {
          while (forwarded.length === 0) await new Promise((r) => setTimeout(r, 10));
        })(),
        2000,
        "forward new_session",
      );
      const first = forwarded[0]!;
      expect(first.type).toBe("new_session");
      expect(first.id).toMatch(/^gw-\d+-c1$/);
      // 回帧 id 还原
      gateway.handleAgentFrame({ id: first.id, type: "session", sessionId: "s-1" });
      const routed = await nextMessage(ws);
      expect(routed).toMatchObject({ id: "c1", type: "session", sessionId: "s-1" });

      // prompt 幂等：同 id 第二次只回 accepted，不再转发
      ws.send(JSON.stringify({ type: "prompt", id: "p1", text: "hi" }));
      const accepted1 = await nextMessage(ws);
      expect(accepted1).toMatchObject({ id: "p1", type: "accepted" });
      const promptFrame = forwarded.find((f) => f.type === "prompt")!;
      expect(promptFrame.id).toMatch(/^gw-\d+-p1$/);
      ws.send(JSON.stringify({ type: "prompt", id: "p1", text: "hi" }));
      const accepted2 = await nextMessage(ws);
      expect(accepted2).toMatchObject({ id: "p1", type: "accepted", duplicate: true });
      expect(forwarded.filter((f) => f.type === "prompt")).toHaveLength(1);

      // chunk 流最终 finish 后路由回收
      gateway.handleAgentFrame({
        id: promptFrame.id,
        chunk: { type: "text-delta", id: "t1", delta: "hello" },
      });
      const chunk = await nextMessage(ws);
      expect(chunk).toMatchObject({ id: "p1", chunk: { type: "text-delta", delta: "hello" } });
      gateway.handleAgentFrame({ id: promptFrame.id, chunk: { type: "finish" } });
      const finish = await nextMessage(ws);
      expect(finish).toMatchObject({ id: "p1", chunk: { type: "finish" } });

      // 无 id 通知：白名单广播，非白名单丢弃
      gateway.handleAgentFrame({ type: "session_state", sessionId: "s-1", phase: "running" });
      const state = await nextMessage(ws);
      expect(state).toMatchObject({ type: "session_state", sessionId: "s-1" });
      gateway.handleAgentFrame({ type: "some_internal_debug", foo: 1 });
      gateway.handleAgentFrame({ type: "sessions_changed", op: "created", sessionId: "s-2" });
      const changed = await nextMessage(ws);
      expect(changed).toMatchObject({ type: "sessions_changed", op: "created" });

      // 桌面管理面默认拒绝
      ws.send(JSON.stringify({ type: "set_credential", id: "x1", provider: "openai" }));
      const denied = await nextMessage(ws);
      expect(denied).toMatchObject({ id: "x1", type: "error" });
      expect(denied.error?.code).toBe("REMOTE_DENIED");
      expect(forwarded.some((f) => f.type === "set_credential")).toBe(false);

      // 续接鉴权（pair 码）
      const ws2 = await connect(url);
      try {
        ws2.send(JSON.stringify({ type: "pair", code: gateway.pairCode }));
        const paired = await nextMessage(ws2);
        expect(paired).toMatchObject({ type: "paired", token: "secret-token" });
      } finally {
        ws2.close();
      }
    } finally {
      ws.close();
      await gateway.close();
    }
  });

  test("close 先送出 closed 帧再结束连接", async () => {
    const gateway = await startAgentGateway({
      host: "127.0.0.1",
      port: 0,
      token: "close-frame-token",
      onClientLine: () => undefined,
      log: () => undefined,
    });
    const ws = await connect(`ws://127.0.0.1:${gateway.port}/ws`);
    try {
      await auth(ws, "close-frame-token");
      const closedFrame = nextMessage(ws);
      const closing = gateway.close();
      await expect(
        withTimeout(closedFrame, 1500, "closed frame"),
      ).resolves.toMatchObject({ type: "closed", reason: "gateway stopped" });
      ws.close();
      await withTimeout(closing, 3000, "gateway close");
    } finally {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  });

  test("allowAdmin 放行管理命令；healthz 与静态回退可用", async () => {
    const forwarded: Array<Record<string, any>> = [];
    const gateway = await startAgentGateway({
      host: "127.0.0.1",
      port: 0,
      token: "t2",
      allowAdmin: true,
      onClientLine: (line) => {
        forwarded.push(JSON.parse(line) as Record<string, any>);
      },
      log: () => undefined,
    });
    try {
      const health = await fetch(`http://127.0.0.1:${gateway.port}/healthz`).then(
        (r) => r.json() as Promise<Record<string, unknown>>,
      );
      expect(health).toMatchObject({ ok: true, name: "kova-agent-server" });
      expect(health.pid).toBeUndefined();
      expect(health.connections).toBeUndefined();

      const ws = await connect(`ws://127.0.0.1:${gateway.port}/ws`);
      try {
        await auth(ws, "t2");
        ws.send(JSON.stringify({ type: "set_credential", id: "x1", provider: "openai" }));
        await withTimeout(
          (async () => {
            while (!forwarded.some((f) => f.type === "set_credential")) {
              await new Promise((r) => setTimeout(r, 10));
            }
          })(),
          2000,
          "allowAdmin forward",
        );
        const forwardedFrame = forwarded.find((f) => f.type === "set_credential")!;
        expect(forwardedFrame.id).toMatch(/^gw-\d+-x1$/);
      } finally {
        ws.close();
      }
    } finally {
      await gateway.close();
    }
  });

  test("allowlist 策略：默认只放会话/聊天命令，未知新命令与设置命令被拒", async () => {
    const forwarded: Array<Record<string, any>> = [];
    const gateway = await startAgentGateway({
      host: "127.0.0.1",
      port: 0,
      token: "allowlist-test-token",
      policy: "allowlist",
      onClientLine: (line) => {
        forwarded.push(JSON.parse(line) as Record<string, any>);
      },
      log: () => undefined,
    });
    try {
      const ws = await connect(`ws://127.0.0.1:${gateway.port}/ws`);
      try {
        await auth(ws, "allowlist-test-token");
        ws.send(JSON.stringify({ type: "new_session", id: "ok1", cwd: "/tmp" }));
        await withTimeout(
          (async () => {
            while (!forwarded.some((f) => f.id === "gw-1-ok1")) {
              await new Promise((r) => setTimeout(r, 10));
            }
          })(),
          2000,
          "allowed new_session",
        );
        ws.send(JSON.stringify({ type: "add_custom_provider", id: "no1", name: "x" }));
        const denied1 = await nextMessage(ws);
        expect(denied1).toMatchObject({ id: "no1", type: "error" });
        expect(denied1.error?.code).toBe("REMOTE_DENIED");
        ws.send(JSON.stringify({ type: "some_future_internal_command", id: "no2" }));
        const denied2 = await nextMessage(ws);
        expect(denied2).toMatchObject({ id: "no2", type: "error" });
        expect(denied2.error?.code).toBe("REMOTE_DENIED");
        expect(forwarded.some((f) => f.type === "add_custom_provider")).toBe(false);
        expect(forwarded.some((f) => f.type === "some_future_internal_command")).toBe(false);
      } finally {
        ws.close();
      }
    } finally {
      await gateway.close();
    }
  });

  test("prompt 在首个请求受理完成前的并发重复只转发一次，失败后允许重试", async () => {
    const forwarded: Array<Record<string, any>> = [];
    const pending: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
    const gateway = await startAgentGateway({
      host: "127.0.0.1",
      port: 0,
      token: "inflight-prompt-token",
      onClientLine: (line) => {
        const frame = JSON.parse(line) as Record<string, any>;
        forwarded.push(frame);
        if (frame.type === "prompt") {
          return new Promise<void>((resolve, reject) => {
            pending.push({ resolve, reject });
          });
        }
      },
      log: () => undefined,
    });
    const ws = await connect(`ws://127.0.0.1:${gateway.port}/ws`);
    try {
      await auth(ws, "inflight-prompt-token");
      const waitPending = async (count: number) => {
        await withTimeout(
          (async () => {
            while (pending.length < count) await new Promise((r) => setTimeout(r, 10));
          })(),
          2000,
          `pending prompt ${count}`,
        );
      };
      const waitForwarded = async (predicate: (f: Record<string, any>) => boolean) => {
        await withTimeout(
          (async () => {
            while (!forwarded.some(predicate)) await new Promise((r) => setTimeout(r, 10));
          })(),
          2000,
          "forwarded probe",
        );
      };

      // 首次 p1 尚未 resolve 时立刻重发同载荷：不得再次转发；首个成功后两个请求
      // 分别拿到 accepted（后者标记 duplicate），随后重试直接命中 seen。
      ws.send(JSON.stringify({ type: "prompt", id: "p1", text: "hi" }));
      await waitPending(1);
      ws.send(JSON.stringify({ type: "prompt", id: "p1", text: "hi" }));
      // 同连接帧按序处理：probe 已被转发说明重发帧已进入 inflight/seen 路径。
      ws.send(JSON.stringify({ type: "abort", reason: "probe-p1" }));
      await waitForwarded((f) => f.type === "abort" && f.reason === "probe-p1");
      const p1Replies = collectMessages(ws, 2);
      pending[0]!.resolve();
      const p1 = await p1Replies;
      expect(p1.every((m) => m.id === "p1" && m.type === "accepted")).toBe(true);
      expect(p1.filter((m) => m.duplicate === true)).toHaveLength(1);
      expect(forwarded.filter((f) => f.type === "prompt")).toHaveLength(1);

      ws.send(JSON.stringify({ type: "prompt", id: "p1", text: "hi" }));
      const p1Again = await nextMessage(ws);
      expect(p1Again).toMatchObject({ id: "p1", type: "accepted", duplicate: true });
      expect(forwarded.filter((f) => f.type === "prompt")).toHaveLength(1);

      // p2 首个请求失败：等待中的重复请求一起收到 error，且不写入幂等账，
      // 后续重试会重新转发并成功。
      ws.send(JSON.stringify({ type: "prompt", id: "p2", text: "retry-me" }));
      await waitPending(2);
      ws.send(JSON.stringify({ type: "prompt", id: "p2", text: "retry-me" }));
      ws.send(JSON.stringify({ type: "abort", reason: "probe-p2" }));
      await waitForwarded((f) => f.type === "abort" && f.reason === "probe-p2");
      const p2Replies = collectMessages(ws, 2);
      pending[1]!.reject(new Error("boom"));
      const p2 = await p2Replies;
      expect(p2.every((m) => m.id === "p2" && m.type === "error")).toBe(true);
      expect(forwarded.filter((f) => f.type === "prompt")).toHaveLength(2);

      ws.send(JSON.stringify({ type: "prompt", id: "p2", text: "retry-me" }));
      await waitPending(3);
      const retryReply = nextMessage(ws);
      pending[2]!.resolve();
      await expect(retryReply).resolves.toMatchObject({ id: "p2", type: "accepted" });
      expect(forwarded.filter((f) => f.type === "prompt")).toHaveLength(3);
    } finally {
      ws.close();
      await gateway.close();
    }
  });

  test("globally rate-limits failed auth across connections", async () => {
    const gateway = await startAgentGateway({
      host: "127.0.0.1",
      port: 0,
      token: "rate-limit-token-123456",
      policy: "allowlist",
      onClientLine: () => undefined,
      log: () => undefined,
    });
    const url = `ws://127.0.0.1:${gateway.port}/ws`;
    try {
      // 20 次失败（跨新连接，每次 1 次失败）后进入全局限速窗口
      for (let i = 0; i < 20; i++) {
        const ws = await connect(url);
        ws.send(JSON.stringify({ type: "auth", token: "bad" }));
        const res = await nextMessage(ws);
        expect(res.type).toBe("error");
        ws.close();
      }
      const ws = await connect(url);
      ws.send(JSON.stringify({ type: "auth", token: "rate-limit-token-123456" }));
      const blocked = await nextMessage(ws);
      expect(blocked.type).toBe("error");
      expect(String(blocked.errorText)).toContain("too many authentication attempts");
      ws.close();
    } finally {
      await gateway.close();
    }
  });
});

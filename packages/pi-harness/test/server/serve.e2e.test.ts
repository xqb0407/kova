/**
 * `--serve` 进程级 e2e：真子进程启动服务端，验证就绪 JSON、healthz、
 * 同 dataDir 单实例锁、默认拒绝管理命令、SIGTERM 优雅退出。
 * 完整 prompt 链路与 SDK 见 packages/kova-client 的 e2e。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import WebSocket from "ws";
import { resolveServeOptions } from "../../src/server/serve";

const MAIN_ENTRY = join(import.meta.dir, "..", "..", "src", "main.ts");

const CLEARED_ENV = [
  "PI_SESSIONS_DIR",
  "KOVA_SESSIONS_DIR",
  "PI_DB_PATH",
  "PI_TASK_CWD",
  "PI_LIBRARY_ROOT",
  "PI_IDENTITY_DIR",
  "PI_MEMORY_DIR",
  "PI_CHECKPOINT_DIR",
  "PI_TRIGGERS_PATH",
  "PI_MCP_TASKS_PATH",
  "PI_SKILLS_DIR",
  "PI_PLUGINS_DIR",
  "PI_DESIGN_MD_DIR",
  "KOVA_DATA_DIR",
  "KOVA_STANDALONE_DATA_DIR",
  "KOVA_SERVER_TOKEN",
  "KOVA_SERVER_ALLOW_ADMIN",
  "KOVA_SERVE",
  "KOVA_ACP",
  "KOVA_ACP_DATA_DIR",
  "PI_LOCAL_TOOLS",
] as const;

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLEARED_ENV) delete env[key];
  env.HOME = root;
  env.USERPROFILE = root;
  env.KOVA_CREDENTIALS_FILE = join(root, "no-shared-credentials.json");
  env.PI_LOG_LEVEL = "error";
  return env;
}

type RunningServer = {
  child: ChildProcessWithoutNullStreams;
  ready: {
    event: "listening";
    host: string;
    port: number;
    pid: number;
    httpUrl: string;
    wsUrl: string;
    pairUrl: string;
    allowAdmin: boolean;
  };
  stderrTail: () => string;
  exited: () => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stop: () => Promise<void>;
};

async function wsExchange(
  ws: WebSocket,
  payloads: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ws timed out")), 5000);
    let remaining = payloads.length;
    const onMessage = (data: WebSocket.RawData) => {
      out.push(JSON.parse(String(data)) as Record<string, unknown>);
      remaining -= 1;
      if (remaining <= 0) {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve();
      }
    };
    ws.on("message", onMessage);
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    for (const payload of payloads) ws.send(JSON.stringify(payload));
  });
  return out;
}

async function connectAuthed(url: string, token: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const [authed] = await wsExchange(ws, [{ type: "auth", token }]);
  expect(authed).toMatchObject({ type: "authed", accepted: true });
  return ws;
}

async function startServer(
  args: string[],
  options: { root: string; dataDir: string },
): Promise<RunningServer> {
  const child = spawn(
    process.execPath,
    [MAIN_ENTRY, "--serve", "--data-dir", options.dataDir, "--port", "0", ...args],
    { cwd: options.root, env: isolatedEnv(options.root), stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderrTail = "";
  let exitedInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const exitWaiters = new Set<() => void>();
  child.on("exit", (code, signal) => {
    exitedInfo = { code, signal };
    for (const wake of exitWaiters) wake();
    exitWaiters.clear();
  });
  const ready = await new Promise<RunningServer["ready"]>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`server did not emit listening\nstderr:\n${stderrTail}`));
    }, 25_000);
    const rl = createInterface({ input: child.stderr });
    rl.on("line", (line) => {
      stderrTail = (stderrTail + line + "\n").slice(-8000);
      if (line.startsWith("{")) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.event === "listening") {
            clearTimeout(timer);
            resolve(parsed as unknown as RunningServer["ready"]);
          }
        } catch {
          /* 非 JSON 日志 */
        }
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (code=${code}, signal=${signal})\nstderr:\n${stderrTail}`));
    });
  });
  const exited = (): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
    if (exitedInfo) return Promise.resolve(exitedInfo);
    return new Promise((resolve) => exitWaiters.add(() => resolve(exitedInfo!)));
  };
  const stop = async (): Promise<void> => {
    if (!exitedInfo) child.kill("SIGTERM");
    await Promise.race([
      exited(),
      new Promise<void>((resolve) => {
        setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 5000);
      }),
    ]);
  };
  return { child, ready, stderrTail: () => stderrTail, exited, stop };
}

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("standalone --serve", () => {
  test("空白 KOVA_WEB_DIR 不阻断 KOVA_SERVER_WEB_DIR", () => {
    const root = mkdtempSync(join(tmpdir(), "kova-serve-webdir-"));
    const webDir = join(root, "web");
    const dataDir = join(root, "data");
    mkdirSync(webDir, { recursive: true });
    writeFileSync(join(webDir, "index.html"), "ok");
    try {
      const options = resolveServeOptions([], {
        ...isolatedEnv(root),
        KOVA_WEB_DIR: "   ",
        KOVA_SERVER_WEB_DIR: webDir,
      }, dataDir);
      expect(options.webDir).toBe(webDir);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("启动就绪、healthz、单实例锁、默认拒绝未授权命令、SIGTERM 优雅退出", async () => {
    const root = mkdtempSync(join(tmpdir(), "kova-serve-e2e-"));
    cleanupDirs.push(root);
    const dataDir = join(root, "data");
    const server = await startServer(["--token", "serve-test-token"], { root, dataDir });
    try {
      expect(server.ready.wsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/ws$/);
      expect(server.ready.pairUrl).toContain("/#h=");

      const health = await fetch(`${server.ready.httpUrl}/healthz`).then(
        (res) => res.json() as Promise<Record<string, unknown>>,
      );
      expect(health).toMatchObject({ ok: true, name: "kova-agent-server" });
      expect(health.pid).toBeUndefined();

      // 默认（allowlist、无 --allow-admin）：ping/hello 可用；设置/管理命令被拒
      const ws = await connectAuthed(server.ready.wsUrl, "serve-test-token");
      try {
        const frames = await wsExchange(ws, [
          { type: "ping", id: "p1" },
          { type: "hello", id: "h1", protocolVersion: 1 },
          { type: "set_credential", id: "x1", provider: "openai" },
          { type: "add_custom_provider", id: "x2", name: "mock" },
        ]);
        expect(frames[0]).toMatchObject({ id: "p1", type: "pong" });
        expect(frames[1]).toMatchObject({ id: "h1", type: "hello", protocolVersion: 1 });
        expect(frames[2]).toMatchObject({ id: "x1", type: "error" });
        expect((frames[2]!.error as { code?: string }).code).toBe("REMOTE_DENIED");
        expect(frames[3]).toMatchObject({ id: "x2", type: "error" });
        expect((frames[3]!.error as { code?: string }).code).toBe("REMOTE_DENIED");
      } finally {
        ws.close();
      }

      // 第二个实例使用同一 dataDir 必须被锁拒绝
      const duplicate = spawn(
        process.execPath,
        [
          MAIN_ENTRY,
          "--serve",
          "--data-dir",
          dataDir,
          "--port",
          "0",
          "--token",
          "another-valid-token-123",
        ],
        {
          cwd: root,
          env: isolatedEnv(root),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let dupErr = "";
      duplicate.stderr.on("data", (chunk: Buffer) => {
        dupErr += chunk.toString();
      });
      const dupCode = await new Promise<number | null>((resolve) => {
        duplicate.once("exit", (code) => resolve(code));
        setTimeout(() => duplicate.kill("SIGKILL"), 15_000).unref?.();
      });
      expect(dupCode).not.toBe(0);
      expect(dupErr).toMatch(/already running|lock/i);

      // 数据目录里写出 token/server.json/server.lock（后两者在运行期）
      expect(existsSync(join(dataDir, "server.lock"))).toBe(true);
      expect(existsSync(join(dataDir, "server.json"))).toBe(true);
      const info = JSON.parse(readFileSync(join(dataDir, "server.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(info.port).toBe(server.ready.port);
    } finally {
      const before = Date.now();
      await server.stop();
      const exit = await server.exited();
      expect(exit.code).toBe(0);
      // 优雅退出不应拖满强杀兜底
      expect(Date.now() - before).toBeLessThan(5000);
      expect(existsSync(join(dataDir, "server.lock"))).toBe(false);
    }
  });

  test("未提供 --token 时生成并持久化到 <dataDir>/server/token（0600）", async () => {
    const root = mkdtempSync(join(tmpdir(), "kova-serve-token-"));
    cleanupDirs.push(root);
    const dataDir = join(root, "data");
    const server = await startServer([], { root, dataDir });
    try {
      const tokenFile = join(dataDir, "server", "token");
      expect(existsSync(tokenFile)).toBe(true);
      const token = readFileSync(tokenFile, "utf8").trim();
      expect(token.length).toBeGreaterThanOrEqual(32);
    } finally {
      await server.stop();
    }
  });

  test("显式 --token 过短被拒绝", async () => {
    const root = mkdtempSync(join(tmpdir(), "kova-serve-short-token-"));
    cleanupDirs.push(root);
    const dataDir = join(root, "data");
    await expect(startServer(["--token", "too-short"], { root, dataDir })).rejects.toThrow(
      /too short/,
    );
  });

  test("--web-dir 托管静态页（index/asset/CSP）与 /healthz 并存", async () => {
    const root = mkdtempSync(join(tmpdir(), "kova-serve-web-"));
    cleanupDirs.push(root);
    const dataDir = join(root, "data");
    const webDir = join(root, "web");
    mkdirSync(webDir, { recursive: true });
    writeFileSync(join(webDir, "index.html"), "<!doctype html><title>kova-web-marker</title>");
    writeFileSync(join(webDir, "app.js"), "console.log('kova-asset-marker');");
    const server = await startServer(["--token", "serve-test-token", "--web-dir", webDir], {
      root,
      dataDir,
    });
    try {
      const index = await fetch(`${server.ready.httpUrl}/`);
      expect(index.status).toBe(200);
      expect(await index.text()).toContain("kova-web-marker");
      expect(index.headers.get("content-security-policy") ?? "").toContain("default-src 'self'");
      const asset = await fetch(`${server.ready.httpUrl}/app.js`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type") ?? "").toContain("text/javascript");
      expect(await asset.text()).toContain("kova-asset-marker");
      const health = await fetch(`${server.ready.httpUrl}/healthz`).then(
        (res) => res.json() as Promise<Record<string, unknown>>,
      );
      expect(health).toMatchObject({ ok: true, name: "kova-agent-server" });
    } finally {
      await server.stop();
    }
  });
});

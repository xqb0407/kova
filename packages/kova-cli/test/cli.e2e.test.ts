/**
 * kova CLI e2e：统一入口的 app-server --stdio / serve / --web / headless -p。
 * 使用离线 mock provider（examples/mock-provider.ts），不依赖外部模型额度。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { KovaClient, StdioTransport } from "kova-client";
import {
  demoRouter,
  startMockProvider,
  type MockProvider,
} from "../../../examples/mock-provider.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/index.ts");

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
];

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLEARED_ENV) delete env[key];
  env.HOME = root;
  env.USERPROFILE = root;
  env.KOVA_CREDENTIALS_FILE = join(root, "no-shared-credentials.json");
  env.PI_LOG_LEVEL = "error";
  return env;
}

const cleanups: Array<() => void | Promise<void>> = [];
afterAll(async () => {
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
});

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function seedMockProvider(
  root: string,
  dataDir: string,
  workspace: string,
  mock: MockProvider,
  options: { setDefaultModel?: boolean } = {},
): Promise<{ provider: string }> {
  const client = new KovaClient({
    transport: new StdioTransport({ dataDir, cwd: workspace, env: isolatedEnv(root) }),
  });
  await client.start();
  try {
    const added = await client.addCustomProvider({
      name: "mock",
      baseUrl: mock.baseUrl,
      apiKey: "test-key",
      api: "openai-chat",
      models: [
        {
          id: "mock-model",
          name: "Mock Model",
          contextWindow: 200_000,
          maxTokens: 8_192,
        },
      ],
    });
    if (options.setDefaultModel !== false) {
      await client.setModel({ provider: added.provider, modelId: "mock-model" });
    }
    return { provider: added.provider };
  } finally {
    await client.close();
  }
}

function runCli(
  root: string,
  args: string[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: root,
      env: { ...isolatedEnv(root), ...(options.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (options.timeoutMs) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, options.timeoutMs);
    }
    child.once("exit", (code) => {
      if (timer) clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
    child.once("error", (err) => {
      if (timer) clearTimeout(timer);
      resolveRun({ code: 1, stdout, stderr: `${stderr}\n${err.message}` });
    });
  });
}

type ServeHandle = {
  child: ChildProcess;
  ready: { event: "listening"; port: number; httpUrl: string; wsUrl: string; pairUrl: string };
  stop: () => Promise<number | null>;
};

async function startCliServe(
  root: string,
  cliArgs: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<ServeHandle> {
  const child = spawn(process.execPath, [CLI_ENTRY, ...cliArgs], {
    cwd: root,
    env: { ...isolatedEnv(root), ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderrTail = "";
  let exitInfo: { code: number | null } | null = null;
  child.once("exit", (code) => {
    exitInfo = { code };
  });
  const ready = await new Promise<ServeHandle["ready"]>((resolveReady, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`CLI serve not ready\nstderr:\n${stderrTail}`)),
      25_000,
    );
    const rl = createInterface({ input: child.stderr });
    rl.on("line", (line) => {
      stderrTail = (stderrTail + line + "\n").slice(-8000);
      if (!line.startsWith("{")) return;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.event === "listening") {
          clearTimeout(timer);
          resolveReady(parsed as unknown as ServeHandle["ready"]);
        }
      } catch {
        /* ignore */
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`CLI serve exited early (${code})\n${stderrTail}`));
    });
  });
  return {
    child,
    ready,
    stop: async () => {
      if (!exitInfo) child.kill("SIGTERM");
      return new Promise<number | null>((resolveStop) => {
        if (exitInfo) {
          resolveStop(exitInfo.code);
          return;
        }
        let timer: ReturnType<typeof setTimeout> | null = null;
        child.once("exit", (code) => {
          if (timer) clearTimeout(timer);
          resolveStop(code);
        });
        timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
          resolveStop(null);
        }, 5000);
        timer.unref?.();
      });
    },
  };
}

describe("kova CLI", () => {
  test("--help / --version", async () => {
    const root = makeRoot("kova-cli-help-");
    const help = await runCli(root, ["--help"], { timeoutMs: 10_000 });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("kova app-server --stdio");
    expect(help.stdout).toContain("--output-format");
    const version = await runCli(root, ["--version"], { timeoutMs: 10_000 });
    expect(version.code).toBe(0);
    expect(version.stdout.trim().length).toBeGreaterThan(0);
    const providerHelp = await runCli(root, ["provider", "help"], { timeoutMs: 10_000 });
    expect(providerHelp.code).toBe(0);
    expect(providerHelp.stdout).toContain("kova provider add");
  });

  test("provider / model / token：无桌面的配置命令", async () => {
    const root = makeRoot("kova-cli-config-");
    const dataDir = join(root, "data");
    // 共享凭据镜像存在且为空：若 config CLI 不跳过注入，provider add 后的
    // 下一条命令会在 worker 启动时把它删掉，model set 就会 not found。
    const sharedCredentials = join(root, "shared-credentials.json");
    writeFileSync(
      sharedCredentials,
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        credentials: {},
        customProviders: [],
        models: [],
      }),
    );
    const env = {
      KOVA_TEST_API_KEY: "test-key",
      KOVA_CREDENTIALS_FILE: sharedCredentials,
    };

    const add = await runCli(
      root,
      [
        "provider",
        "add",
        "--data-dir",
        dataDir,
        "--name",
        "Demo",
        "--base-url",
        "https://example.com/v1",
        "--api",
        "openai-chat",
        "--model",
        "demo-model",
        "--api-key-env",
        "KOVA_TEST_API_KEY",
      ],
      { timeoutMs: 30_000, env },
    );
    expect(add.code).toBe(0);
    expect(add.stdout.trim()).toBe("custom-demo");

    const listJson = await runCli(root, ["provider", "list", "--data-dir", dataDir, "--json"], {
      timeoutMs: 30_000,
      env,
    });
    expect(listJson.code).toBe(0);
    const listed = JSON.parse(listJson.stdout.trim()) as {
      providers: Array<Record<string, unknown>>;
    };
    expect(listed.providers).toHaveLength(1);
    expect(listed.providers[0]).toMatchObject({
      providerId: "custom-demo",
      name: "Demo",
      api: "openai-chat",
      hasApiKey: true,
    });

    const models = await runCli(root, ["model", "list", "--data-dir", dataDir, "--json"], {
      timeoutMs: 30_000,
      env,
    });
    expect(models.code).toBe(0);
    const modelFrame = JSON.parse(models.stdout.trim()) as {
      models: Array<Record<string, unknown>>;
    };
    expect(
      modelFrame.models.some(
        (row) => row.provider === "custom-demo" && row.id === "demo-model" && row.authed === true,
      ),
    ).toBe(true);

    const set = await runCli(
      root,
      ["model", "set", "custom-demo/demo-model", "--data-dir", dataDir, "--json"],
      { timeoutMs: 30_000, env },
    );
    expect(set.code).toBe(0);
    expect(JSON.parse(set.stdout.trim())).toMatchObject({
      type: "model",
      provider: "custom-demo",
      modelId: "demo-model",
    });

    const missingToken = await runCli(root, ["token", "show", "--data-dir", dataDir], {
      timeoutMs: 10_000,
      env,
    });
    expect(missingToken.code).toBe(1);
    expect(missingToken.stderr).toContain("no server token");

    // 崩溃残留的过期临时文件应在 rotate 后顺手清掉
    const serverDir = join(dataDir, "server");
    mkdirSync(serverDir, { recursive: true });
    const staleTmp = join(serverDir, "token.tmp-999999-stale");
    writeFileSync(staleTmp, "stale\n");
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(staleTmp, staleAt, staleAt);

    const rotate = await runCli(root, ["token", "rotate", "--data-dir", dataDir], {
      timeoutMs: 10_000,
      env,
    });
    expect(rotate.code).toBe(0);
    expect(rotate.stdout.trim()).toMatch(/^[0-9a-f]{16}$/);
    expect(existsSync(staleTmp)).toBe(false);
    const tokenPath = join(dataDir, "server", "token");
    if (process.platform !== "win32") {
      expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    }

    const shown = await runCli(root, ["token", "show", "--data-dir", dataDir], {
      timeoutMs: 10_000,
      env,
    });
    expect(shown.code).toBe(0);
    expect(shown.stdout.trim()).toBe(rotate.stdout.trim());

    const reveal = await runCli(root, ["token", "show", "--data-dir", dataDir, "--reveal"], {
      timeoutMs: 10_000,
      env,
    });
    expect(reveal.code).toBe(0);
    expect(reveal.stdout.trim()).toMatch(/^[0-9a-f]{64}$/);
    expect(reveal.stderr).toContain("warning");

    const remove = await runCli(
      root,
      ["provider", "remove", "custom-demo", "--data-dir", dataDir],
      { timeoutMs: 30_000, env },
    );
    expect(remove.code).toBe(0);
    expect(remove.stdout).toContain("removed custom-demo");

    const empty = await runCli(root, ["provider", "list", "--data-dir", dataDir], {
      timeoutMs: 30_000,
      env,
    });
    expect(empty.code).toBe(0);
    expect(empty.stdout).toContain("没有自定义 provider");
  }, 120_000);

  test("app-server --stdio 转发到 standalone worker", async () => {
    const root = makeRoot("kova-cli-app-server-");
    const dataDir = join(root, "data");
    const child = spawn(
      process.execPath,
      [CLI_ENTRY, "app-server", "--stdio", "--data-dir", dataDir],
      { cwd: root, env: isolatedEnv(root), stdio: ["pipe", "pipe", "pipe"] },
    );
    const frames: Array<Record<string, unknown>> = [];
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      try {
        frames.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        /* ignore */
      }
    });
    try {
      await new Promise<void>((resolveReady, reject) => {
        const timer = setTimeout(() => reject(new Error("app-server not ready")), 20_000);
        const waitReady = (): void => {
          if (frames.some((f) => f.type === "pi_restarted")) {
            clearTimeout(timer);
            resolveReady();
          }
        };
        rl.on("line", waitReady);
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`app-server exited early: ${code}`));
        });
      });
      child.stdin.write(`${JSON.stringify({ id: "p1", type: "ping" })}\n`);
      await new Promise<void>((resolvePong, reject) => {
        const timer = setTimeout(() => reject(new Error("no pong")), 10_000);
        const onLine = (line: string): void => {
          try {
            const frame = JSON.parse(line) as { id?: string; type?: string };
            if (frame.id === "p1" && frame.type === "pong") {
              clearTimeout(timer);
              rl.off("line", onLine);
              resolvePong();
            }
          } catch {
            /* ignore */
          }
        };
        rl.on("line", onLine);
      });
      child.stdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
      const code = await new Promise<number | null>((resolveExit) => {
        child.once("exit", (exitCode) => resolveExit(exitCode));
      });
      expect(code).toBe(0);
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
    }
  }, 60_000);

  test("headless -p：text / json / stream-json", async () => {
    const root = makeRoot("kova-cli-headless-");
    const dataDir = join(root, "data");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const mock = await startMockProvider(demoRouter);
    cleanups.push(() => mock.close());
    await seedMockProvider(root, dataDir, workspace, mock);

    const textRun = await runCli(
      root,
      ["-p", "write a demo file", "--data-dir", dataDir, "--cwd", workspace, "--output-format", "text"],
      { timeoutMs: 60_000 },
    );
    expect(textRun.code).toBe(0);
    expect(textRun.stdout).toContain("完成");
    expect(textRun.stdout.trim().startsWith("{")).toBe(false);
    const file = join(workspace, "kova-demo.txt");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("hello from kova demo");

    rmSync(file, { force: true });
    const jsonRun = await runCli(
      root,
      ["--output-format", "json", "--data-dir", dataDir, "--cwd", workspace, "-p", "write a demo file"],
      { timeoutMs: 60_000 },
    );
    expect(jsonRun.code).toBe(0);
    const jsonResult = JSON.parse(jsonRun.stdout.trim()) as Record<string, unknown>;
    expect(jsonResult.ok).toBe(true);
    expect(String(jsonResult.response)).toContain("完成");
    expect(typeof jsonResult.sessionId).toBe("string");
    expect(typeof jsonResult.threadId).toBe("string");

    rmSync(file, { force: true });
    const streamRun = await runCli(
      root,
      [
        "-p",
        "write a demo file",
        "--data-dir",
        dataDir,
        "--cwd",
        workspace,
        "--output-format",
        "stream-json",
      ],
      { timeoutMs: 60_000 },
    );
    expect(streamRun.code).toBe(0);
    const events = streamRun.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events[0]).toMatchObject({ type: "init" });
    expect(events.some((e) => e.type === "tool_use" && e.name === "write")).toBe(true);
    expect(events.some((e) => e.type === "tool_result" && e.isError === false)).toBe(true);
    expect(events.some((e) => e.type === "message" && typeof e.delta === "string")).toBe(true);
    const last = events.at(-1)!;
    expect(last).toMatchObject({ type: "result", ok: true });
    expect(String(last.response)).toContain("完成");

    const badFormat = await runCli(root, ["-p", "x", "--output-format", "bogus"], {
      timeoutMs: 10_000,
    });
    expect(badFormat.code).not.toBe(0);
    expect(badFormat.stderr).toContain("--output-format must be one of");

    // 审批：默认非 auto 且无 --always-approve 时拒绝（文件不落盘）；--always-approve 放行
    const deniedWorkspace = join(root, "workspace-denied");
    mkdirSync(deniedWorkspace, { recursive: true });
    const deniedRun = await runCli(
      root,
      [
        "-p",
        "write a demo file",
        "--data-dir",
        dataDir,
        "--cwd",
        deniedWorkspace,
        "--approval-level",
        "ask",
        "--output-format",
        "stream-json",
      ],
      { timeoutMs: 60_000 },
    );
    expect(deniedRun.code).toBe(0);
    expect(existsSync(join(deniedWorkspace, "kova-demo.txt"))).toBe(false);
    expect(deniedRun.stdout).toContain('"type":"approval"');
    expect(deniedRun.stdout).toContain('"approved":false');

    const approvedWorkspace = join(root, "workspace-approved");
    mkdirSync(approvedWorkspace, { recursive: true });
    const approvedRun = await runCli(
      root,
      [
        "-p",
        "write a demo file",
        "--data-dir",
        dataDir,
        "--cwd",
        approvedWorkspace,
        "--approval-level",
        "ask",
        "--always-approve",
        "--output-format",
        "json",
      ],
      { timeoutMs: 60_000 },
    );
    expect(approvedRun.code).toBe(0);
    expect(existsSync(join(approvedWorkspace, "kova-demo.txt"))).toBe(true);
    expect(JSON.parse(approvedRun.stdout.trim())).toMatchObject({ ok: true });

    // 默认 workspace-write：bash 需要审批，无头默认拒绝；--always-approve 才放行
    const defaultWorkspace = join(root, "workspace-default-policy");
    mkdirSync(defaultWorkspace, { recursive: true });
    const defaultRun = await runCli(
      root,
      [
        "-p",
        "run bash please",
        "--data-dir",
        dataDir,
        "--cwd",
        defaultWorkspace,
        "--output-format",
        "stream-json",
      ],
      { timeoutMs: 60_000 },
    );
    expect(defaultRun.code).toBe(0);
    expect(defaultRun.stdout).toContain('"type":"approval"');
    expect(defaultRun.stdout).toContain('"approved":false');
    expect(defaultRun.stdout).not.toContain('"bash-ok"');

    const approvedBashRun = await runCli(
      root,
      [
        "-p",
        "run bash please",
        "--data-dir",
        dataDir,
        "--cwd",
        defaultWorkspace,
        "--always-approve",
        "--output-format",
        "stream-json",
      ],
      { timeoutMs: 60_000 },
    );
    expect(approvedBashRun.code).toBe(0);
    expect(approvedBashRun.stdout).toContain('"type":"approval"');
    expect(approvedBashRun.stdout).toContain('"approved":true');
    expect(approvedBashRun.stdout).toContain("bash-ok");
  }, 120_000);

  test("headless --model / --resume / --continue", async () => {
    const root = makeRoot("kova-cli-resume-");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const mock = await startMockProvider(demoRouter);
    cleanups.push(() => mock.close());

    // --model：数据目录只配置 provider，不设默认模型；靠 --model 建会话成功
    const modelData = join(root, "model-data");
    const seeded = await seedMockProvider(root, modelData, workspace, mock, {
      setDefaultModel: false,
    });
    const modelRun = await runCli(
      root,
      [
        "-p",
        "write a demo file",
        "--data-dir",
        modelData,
        "--cwd",
        workspace,
        "--model",
        `${seeded.provider}/mock-model`,
        "--output-format",
        "json",
      ],
      { timeoutMs: 60_000 },
    );
    expect(modelRun.code).toBe(0);
    expect(JSON.parse(modelRun.stdout.trim())).toMatchObject({ ok: true });

    // --resume：同一 sessionId 续聊，历史累积
    const dataDir = join(root, "data");
    await seedMockProvider(root, dataDir, workspace, mock);
    const first = await runCli(
      root,
      ["-p", "first turn", "--data-dir", dataDir, "--cwd", workspace, "--output-format", "json"],
      { timeoutMs: 60_000 },
    );
    expect(first.code).toBe(0);
    const firstResult = JSON.parse(first.stdout.trim()) as { sessionId: string };
    expect(typeof firstResult.sessionId).toBe("string");

    const resumed = await runCli(
      root,
      [
        "-p",
        "second turn",
        "--resume",
        firstResult.sessionId,
        "--data-dir",
        dataDir,
        "--cwd",
        workspace,
        "--output-format",
        "stream-json",
      ],
      { timeoutMs: 60_000 },
    );
    expect(resumed.code).toBe(0);
    const resumedEvents = resumed.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(resumedEvents[0]).toMatchObject({
      type: "init",
      sessionId: firstResult.sessionId,
      resumed: true,
    });
    expect(resumedEvents.at(-1)).toMatchObject({
      type: "result",
      ok: true,
      sessionId: firstResult.sessionId,
    });

    // 通过 SDK 读历史确认两轮都落盘在同一会话
    const reader = new KovaClient({
      transport: new StdioTransport({ dataDir, cwd: workspace, env: isolatedEnv(root) }),
    });
    await reader.start();
    try {
      const history = await reader.getHistory({ sessionId: firstResult.sessionId });
      const text = JSON.stringify(history.messages);
      expect(text).toContain("first turn");
      expect(text).toContain("second turn");
    } finally {
      await reader.close();
    }

    // --continue：只有一个会话时续到它
    const continued = await runCli(
      root,
      [
        "-p",
        "third turn",
        "--continue",
        "--data-dir",
        dataDir,
        "--cwd",
        workspace,
        "--output-format",
        "json",
      ],
      { timeoutMs: 60_000 },
    );
    expect(continued.code).toBe(0);
    expect(JSON.parse(continued.stdout.trim())).toMatchObject({
      ok: true,
      sessionId: firstResult.sessionId,
    });

    // resume 未显式传 --approval-level 时保留会话原审批档（不覆盖成默认 workspace-write）
    const autoWorkspace = join(root, "workspace-auto");
    mkdirSync(autoWorkspace, { recursive: true });
    const autoCreated = await runCli(
      root,
      [
        "-p",
        "write a demo file",
        "--data-dir",
        dataDir,
        "--cwd",
        autoWorkspace,
        "--approval-level",
        "auto",
        "--output-format",
        "json",
      ],
      { timeoutMs: 60_000 },
    );
    expect(autoCreated.code).toBe(0);
    const autoSessionId = (JSON.parse(autoCreated.stdout.trim()) as { sessionId: string }).sessionId;
    rmSync(join(autoWorkspace, "kova-demo.txt"), { force: true });
    const autoResumed = await runCli(
      root,
      [
        "-p",
        "write a demo file",
        "--resume",
        autoSessionId,
        "--data-dir",
        dataDir,
        "--cwd",
        autoWorkspace,
        "--output-format",
        "json",
      ],
      { timeoutMs: 60_000 },
    );
    expect(autoResumed.code).toBe(0);
    const planningReader = new KovaClient({
      transport: new StdioTransport({ dataDir, cwd: autoWorkspace, env: isolatedEnv(root) }),
    });
    await planningReader.start();
    try {
      const planning = await planningReader.request({
        type: "get_planning_state",
        threadId: autoSessionId,
        sessionId: autoSessionId,
      });
      expect(planning.approvalLevel).toBe("auto");
    } finally {
      await planningReader.close();
    }

    const conflict = await runCli(
      root,
      [
        "-p",
        "x",
        "--resume",
        firstResult.sessionId,
        "--continue",
        "--data-dir",
        dataDir,
        "--cwd",
        workspace,
      ],
      { timeoutMs: 10_000 },
    );
    expect(conflict.code).not.toBe(0);
    expect(conflict.stderr).toContain("--resume and --continue cannot be used together");
  }, 120_000);

  test("serve 与 --web --no-open 启动同一服务", async () => {
    const root = makeRoot("kova-cli-serve-");
    const token = "cli-serve-token-123456";
    const serve = await startCliServe(root, [
      "serve",
      "--data-dir",
      join(root, "data"),
      "--port",
      "0",
      "--token",
      token,
    ]);
    try {
      const health = await fetch(`${serve.ready.httpUrl}/healthz`).then(
        (res) => res.json() as Promise<Record<string, unknown>>,
      );
      expect(health).toMatchObject({ ok: true, name: "kova-agent-server" });
      expect(serve.ready.pairUrl).toContain("#h=");
    } finally {
      const code = await serve.stop();
      expect(code).toBe(0);
    }

    const webToken = "cli-web-token-123456";
    const web = await startCliServe(root, [
      "--web",
      "--no-open",
      "--data-dir",
      join(root, "web-data"),
      "--port",
      "0",
      "--token",
      webToken,
    ]);
    try {
      const health = await fetch(`${web.ready.httpUrl}/healthz`).then(
        (res) => res.json() as Promise<Record<string, unknown>>,
      );
      expect(health).toMatchObject({ ok: true, name: "kova-agent-server" });
    } finally {
      const code = await web.stop();
      expect(code).toBe(0);
    }

    if (process.platform !== "win32") {
      // 自动打开浏览器路径：用 KOVA_BROWSER_OPEN_CMD 注入假 opener（不真开 GUI）
      const opener = join(root, "fake-opener.sh");
      const marker = join(root, "opened-url.txt");
      writeFileSync(
        opener,
        `#!/bin/sh\nprintf '%s' "$1" > "$KOVA_OPEN_MARKER"\n`,
        "utf8",
      );
      chmodSync(opener, 0o755);
      const autoWeb = await startCliServe(
        root,
        [
          "--web",
          "--data-dir",
          join(root, "auto-web-data"),
          "--port",
          "0",
          "--token",
          "cli-auto-web-token-123456",
        ],
        { KOVA_BROWSER_OPEN_CMD: opener, KOVA_OPEN_MARKER: marker },
      );
      try {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline && !existsSync(marker)) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(existsSync(marker)).toBe(true);
        const openedUrl = readFileSync(marker, "utf8").trim();
        expect(openedUrl).toContain("#h=");
        expect(openedUrl.startsWith(autoWeb.ready.httpUrl)).toBe(true);
      } finally {
        const code = await autoWeb.stop();
        expect(code).toBe(0);
      }
    }
  }, 60_000);
});

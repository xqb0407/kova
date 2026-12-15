#!/usr/bin/env node
/**
 * Worktree 外部删除 → 解除绑定 端到端测试（隔离数据目录 + 本地 mock 模型 +
 * 真实渲染层/主进程/sidecar）：
 *   node apps/electron/scripts/e2e-worktree-detach.mjs
 *
 * 前置提醒：桌面实例启动即整文件重建 ~/.kova/credentials.json（用户级导出）。
 * 本脚本自拉 Electron，launch env 必须同时设 KOVA_DATA_DIR 与
 * KOVA_CREDENTIALS_FILE（都指向临时沙箱根），否则会覆盖开发机真实共享凭据。
 *
 * 断言：
 *  1. new_session 能在临时 git 仓库创建受管 worktree 会话；
 *  2. 绕过 App 直接从磁盘删除 worktree 目录后，发送被 harness 拒绝并出现
 *     「Worktree 工作目录已在磁盘上被删除」错误提示（不是无声无息）；
 *  3. 快速查看里「解除 Worktree 绑定」两段确认后成功；
 *  4. 解绑后 thread_snapshot 的 workspacePath 回到原仓库、worktreeId 消失；
 *  5. 解绑后再次发送能收到 mock 回复。
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "../../..");
const electronDir = join(repoRoot, "apps", "electron");
const sidecarDir = join(repoRoot, "apps", "sidecar", "pi-agent");
const devUrl = process.env.KOVA_DEV_URL ?? "http://localhost:3000";
const keep = process.env.KEEP === "1";

function resolveBun() {
  if (process.env.BUN_BIN) return resolve(process.env.BUN_BIN);
  if (process.versions.bun) return process.execPath;
  try {
    return execFileSync(process.platform === "win32" ? "where" : "which", ["bun"], {
      encoding: "utf8",
    })
      .split(/\r?\n/)[0]
      .trim();
  } catch {
    return "";
  }
}
const bunBin = resolveBun();

const requireFromRepo = createRequire(join(repoRoot, "package.json"));
const { _electron } = requireFromRepo("playwright-core");
const requireFromElectron = createRequire(join(electronDir, "package.json"));
const electronPath = requireFromElectron("electron");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (message) => {
  throw new Error(message);
};
const assert = (cond, message) => {
  if (!cond) fail(message);
};

/* ------------------------------- 环境准备 ------------------------------- */

const reachable = async () => {
  try {
    const res = await fetch(devUrl, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
};

let nextProc = null;
async function ensureDevServer() {
  if (await reachable()) return;
  console.log(`[e2e] starting next dev on ${devUrl} ...`);
  nextProc = spawn("bun", ["run", "--filter", "desktop", "dev"], {
    cwd: repoRoot,
    stdio: "inherit",
    detached: process.platform !== "win32",
  });
  for (let i = 0; i < 120; i += 1) {
    if (await reachable()) {
      console.log("[e2e] next dev ready");
      return;
    }
    await sleep(1000);
  }
  fail(`next dev did not become reachable at ${devUrl} within 120s`);
}
function stopDevServer() {
  if (!nextProc) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/T", "/F", "/PID", String(nextProc.pid)], { stdio: "ignore" });
    } else {
      process.kill(-nextProc.pid, "SIGTERM");
    }
  } catch {
    /* 已退出 */
  }
  nextProc = null;
}

function ensureElectronMain() {
  if (process.env.SKIP_BUILD === "1") return;
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

/* ------------------------------- mock 模型 ------------------------------- */

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
    .join("\n");
};

const decideReply = (messages) => {
  const lastUser = messages
    .filter((message) => message?.role === "user")
    .map((message) => textOf(message.content))
    .at(-1) ?? "";
  if (lastUser.includes("after detach")) return "detach ok";
  if (lastUser.includes("first")) return "worktree ready";
  if (lastUser.includes("E2E_DETACH_REJECT")) return "should not happen";
  return "ok";
};

function startMockProvider() {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "mock-model", object: "model" }] }));
        return;
      }
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        /* 空请求 */
      }
      const reply = decideReply(Array.isArray(body.messages) ? body.messages : []);
      const id = `chatcmpl-${Date.now()}`;
      if (body.stream === false) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            model: "mock-model",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: reply },
                finish_reason: "stop",
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const chunk = (delta, finish) =>
        ({
          id,
          object: "chat.completion.chunk",
          model: "mock-model",
          choices: [{ index: 0, delta, finish_reason: finish }],
        });
      res.write(`data: ${JSON.stringify(chunk({ role: "assistant", content: reply }, null))}\n\n`);
      res.write(`data: ${JSON.stringify(chunk({}, "stop"))}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
    });
  });
}

/* -------------------------------- 启动应用 -------------------------------- */

async function launch(dataDir) {
  const app = await _electron.launch({
    executablePath: electronPath,
    args: [".", "--dev"],
    cwd: electronDir,
    env: {
      ...process.env,
      KOVA_DATA_DIR: dataDir,
      // 桌面启动即整文件重建 ~/.kova/credentials.json（用户级导出）：E2E 必须指到
      // 沙箱里，否则会把开发机真实的共享凭据镜像覆盖成测试数据
      KOVA_CREDENTIALS_FILE: join(dataDir, "shared-credentials.json"),
      KOVA_RUN_LEASE_DIR: join(dataDir, "run-leases"),
      KOVA_WORKER_BIN: bunBin,
      KOVA_WORKER_ARGS: JSON.stringify(["src/index.ts"]),
      KOVA_WORKER_CWD: sidecarDir,
      KOVA_DEV_URL: devUrl,
    },
    timeout: 60_000,
  });
  const page = await app.firstWindow({ timeout: 60_000 });
  await page.waitForLoadState("domcontentloaded");
  await sleep(1800);
  await page.evaluate(() => {
    try {
      localStorage.setItem("onboarding.completed.v1", "1");
      const raw = localStorage.getItem("ui.prefs");
      const prefs = raw ? JSON.parse(raw) : {};
      localStorage.setItem("ui.prefs", JSON.stringify({ ...prefs, locale: "zh" }));
    } catch {
      /* 隐私模式 */
    }
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(2500);
  try {
    await page.getByRole("button", { name: "知道了", exact: true }).click({ timeout: 1200 });
    await sleep(400);
  } catch {
    /* 未弹 */
  }
  return { app, page };
}

async function installPiCall(page) {
  await page.evaluate(() => {
    window.__e2eCall = async (payload, timeoutMs = 60_000) => {
      const res = await window.kovaHost.invoke("pi_request", { payload, timeoutMs });
      if (!res || res.ok !== true) throw new Error(res?.error ?? "pi_request failed");
      return JSON.parse(res.value);
    };
  });
}

async function injectMockModel(page, baseUrl) {
  const result = await page.evaluate(async ({ baseUrl }) => {
    const added = await window.__e2eCall({
      type: "add_custom_provider",
      name: "mock",
      baseUrl,
      apiKey: "test-key",
      api: "openai-chat",
      models: [{ id: "mock-model", name: "Mock Model", contextWindow: 200_000, maxTokens: 8_192 }],
    });
    await window.__e2eCall({ type: "set_model", provider: added.provider, modelId: "mock-model" });
    return { provider: added.provider };
  }, { baseUrl });
  assert(result?.provider, "mock provider injection failed");
  return result;
}

async function waitForText(page, text, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const body = await page.evaluate(() => document.body.innerText);
    if (body.includes(text)) return body;
    await sleep(250);
  }
  const body = await page.evaluate(() => document.body.innerText);
  fail(`text not found: ${text}\n--- body tail ---\n${body.slice(-1200)}`);
}

async function typeAndSend(page, text) {
  await page.evaluate(() => {
    document.querySelector(".cm-content")?.focus?.();
  });
  await page.waitForTimeout(150);
  await page.keyboard.type(text, { delay: 10 });
  await page.waitForTimeout(250);
  await page.keyboard.press("Enter");
}

/* --------------------------------- 主流程 --------------------------------- */

const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-worktree-detach-"));
const repoDir = join(dataDir, "repo");
const shots = join(dataDir, "shots");
mkdirSync(repoDir, { recursive: true });
mkdirSync(shots, { recursive: true });

const runGit = (...args) =>
  execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8" }).trim();
runGit("init", "-q", "-b", "main");
writeFileSync(join(repoDir, "README.md"), "detach e2e\n");
runGit("add", ".");
runGit("-c", "user.name=E2E", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "init");
const repoReal = realpathSync(repoDir);

let app = null;
let mock = null;
const result = { ok: false, steps: [] };
try {
  ensureDevServer();
  ensureElectronMain();
  mock = await startMockProvider();
  result.mockBaseUrl = mock.baseUrl;

  const launched = await launch(dataDir);
  app = launched.app;
  const page = launched.page;
  await installPiCall(page);
  const injected = await injectMockModel(page, mock.baseUrl);

  // 受信根：worktree 创建要求 repo 在 kv workspace 或项目根内
  await page.evaluate(async ({ repoDir }) => {
    await window.kovaHost.invoke("kv_set", { key: "workspace", value: repoDir });
  }, { repoDir });

  const session = await page.evaluate(
    async ({ repoDir, provider }) => {
      const requestId = `e2e-wt-${Date.now()}`;
      const created = await window.__e2eCall({
        type: "new_session",
        threadId: `e2e-wt-thread-${Date.now()}`,
        cwd: repoDir,
        model: { provider, modelId: "mock-model" },
        worktree: { requestId, repoRoot: repoDir, base: "main" },
      });
      return { sessionId: created.sessionId, cwd: created.cwd, worktreeId: created.worktreeId };
    },
    { repoDir, provider: injected.provider },
  );
  assert(session?.sessionId, "new_session returned no sessionId");
  assert(session?.cwd && session.cwd !== repoDir, "worktree cwd was not created");
  result.session = session;
  result.steps.push("worktree session created");

  await page.evaluate((sessionId) => {
    window.dispatchEvent(new CustomEvent("app:open-session", { detail: { sessionId } }));
  }, session.sessionId);
  await page.waitForSelector('button[aria-label="快速查看"]', { timeout: 20_000 });
  await sleep(800);

  // worktree 会话首轮前 UI 仍需显式选一次模型（noModel 闸门）
  try {
    await page.keyboard.press("Escape");
    await sleep(300);
  } catch {
    /* 无弹层 */
  }
  const modelGate = page.getByText("请选择模型", { exact: true }).first();
  if ((await modelGate.count()) > 0) {
    await modelGate.click();
    await sleep(600);
    await page.getByText("Mock Model", { exact: true }).last().click();
    await sleep(700);
    result.steps.push("model selected");
  }

  await typeAndSend(page, "first message");
  await waitForText(page, "worktree ready");
  result.steps.push("first turn replied");

  // 外部删除：绕过 App 的 worktree_remove
  rmSync(session.cwd, { recursive: true, force: true });
  result.steps.push("worktree directory removed externally");

  await typeAndSend(page, "E2E_DETACH_REJECT");
  await waitForText(page, "Worktree 工作目录已在磁盘上被删除", 20_000);
  result.steps.push("pre-detach send surfaced worktree error");

  await page.getByRole("button", { name: "快速查看" }).click();
  await waitForText(page, "解除 Worktree 绑定");
  await page.getByRole("button", { name: "解除 Worktree 绑定" }).click();
  await page.getByRole("button", { name: "再次点击确认解除绑定" }).click();
  await waitForText(page, "已解除 Worktree 绑定", 20_000);
  result.steps.push("detach action succeeded");

  const snapshot = await page.evaluate(async ({ sessionId }) => {
    const res = await window.__e2eCall({ type: "thread_snapshot", sessionId });
    return res?.snapshot?.metadata ?? null;
  }, { sessionId: session.sessionId });
  assert(snapshot, "thread_snapshot returned no metadata");
  assert(
    snapshot.workspacePath === repoReal,
    `workspacePath not restored: ${snapshot.workspacePath} (expected ${repoReal})`,
  );
  assert(!snapshot.worktreeId, `worktreeId still present: ${snapshot.worktreeId}`);
  result.snapshot = { workspacePath: snapshot.workspacePath, worktreeId: snapshot.worktreeId ?? null };
  result.steps.push("snapshot moved back to project repo");

  const registry = await page.evaluate(async ({ worktreeId, sessionId }) => {
    const res = await window.kovaHost.invoke("worktree_list", {});
    // 直接 kovaHost.invoke 返回 {ok, value} 信封（desktop-bridge 才拆包）
    const payload = res?.ok === true ? res.value : res;
    const list = Array.isArray(payload) ? payload : (payload?.worktrees ?? []);
    const worktree = list.find((item) => item.id === worktreeId);
    return { res, listIds: list.map((item) => item.id), found: Boolean(worktree), sessionIds: worktree?.sessionIds ?? [], sessionId };
  }, { worktreeId: session.worktreeId, sessionId: session.sessionId });
  assert(registry.found, `worktree record disappeared from registry list: ${JSON.stringify(registry).slice(0, 1200)}`);
  assert(
    !registry.sessionIds.includes(registry.sessionId),
    `worktree still binds detached session: ${JSON.stringify(registry.sessionIds)}`,
  );
  result.steps.push("registry binding removed");

  await typeAndSend(page, "after detach");
  await waitForText(page, "detach ok", 20_000);
  result.steps.push("post-detach turn replied");

  await page.screenshot({ path: join(shots, "final.png"), fullPage: true });
  result.ok = true;
} catch (error) {
  result.error = error instanceof Error ? error.message : String(error);
  if (app) {
    try {
      const page = await app.firstWindow();
      await page.screenshot({ path: join(shots, "failure.png"), fullPage: true });
    } catch {
      /* 页面已关 */
    }
  }
  console.error("[e2e] FAIL:", result.error);
} finally {
  try {
    await app?.close();
  } catch {
    /* 已关闭 */
  }
  mock?.server?.close();
  stopDevServer();
  result.shots = shots;
  if (!keep) {
    rmSync(dataDir, { recursive: true, force: true });
    delete result.shots;
  }
  console.log(JSON.stringify(result, null, 2));
}

process.exit(result.ok ? 0 : 1);

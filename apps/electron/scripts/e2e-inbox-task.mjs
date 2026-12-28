#!/usr/bin/env node
/**
 * 收件箱任务完成回投 e2e（隔离数据目录 + 本地 mock 模型 + 真实渲染层 + 真实 sidecar）：
 *   node apps/electron/scripts/e2e-inbox-task.mjs
 *   或 bun run --filter kova-electron-main e2e:inbox-task
 *
 * 不消耗模型额度：本地起 OpenAI 兼容 SSE 端点脚本化返回文本/标题。
 * 覆盖（全部通过真实 DOM 点击）：
 *  1. 种一条外部 GitHub 事项 → 收件箱待关注出现，点开阅读窗
 *  2. 点「交给 Agent」→ 创建新会话、芯片进入输入框并发送
 *  3. mock 模型完成该轮 → sidecar 回投 task 收件箱条目（含事项标题/最终回复）
 *  4. 收件箱出现任务行 → 点开阅读窗：最终回复、打开会话按钮
 *  5. 点「打开会话」回到对话页且能看到回复
 *
 * 隔离：mkdtemp 的 KOVA_DATA_DIR + 同目录 KOVA_CREDENTIALS_FILE。
 * 截图目录打印在结尾；失败保留数据目录与截图，成功时清理数据目录（KEEP=1 保留）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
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

const requireFromRepo = createRequire(join(repo, "package.json"));
const { _electron } = requireFromRepo("playwright-core");
const requireFromElectron = createRequire(join(electronDir, "package.json"));
const electronPath = requireFromElectron("electron");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (message) => {
  throw new Error(message);
};
const assert = (cond, message) => {
  if (!cond) throw new Error(message);
};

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
  if (await reachable()) {
    console.log(`[e2e] reuse dev server: ${devUrl}`);
    return;
  }
  console.log(`[e2e] starting next dev on ${devUrl} ...`);
  nextProc = spawn("bun", ["run", "--filter", "desktop", "dev"], {
    cwd: repo,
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
      execFileSync("taskkill", ["/T", "/F", "/PID", String(nextProc.pid)], {
        stdio: "ignore",
      });
    } else {
      process.kill(-nextProc.pid, "SIGTERM");
    }
  } catch {
    /* 已退出 */
  }
  nextProc = null;
}

function ensureElectronMain() {
  if (existsSync(join(electronDir, "dist", "main.cjs"))) return;
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

/* ------------------------------- 种子数据 ------------------------------- */

const EXTERNAL_GROUP_KEY = "external:github:e2e/repo#42";
const ITEM_TITLE = "E2E GitHub PR：修复登录跳转";

function seedInbox(dataDir) {
  const now = new Date().toISOString();
  const item = {
    id: EXTERNAL_GROUP_KEY,
    kind: "external",
    state: "done",
    outcome: "needs_action",
    priority: 1,
    requiresAction: true,
    title: ITEM_TITLE,
    summary: "请求你评审 · e2e/repo",
    sourceId: "e2e/repo#42",
    createdAt: now,
    updatedAt: now,
    actions: ["open", "mark_read", "archive"],
    deepLink: { url: "https://github.com/e2e/repo/pull/42" },
    external: {
      provider: "github",
      type: "pull_request",
      key: "e2e/repo#42",
      url: "https://github.com/e2e/repo/pull/42",
      status: "Open",
      sourceName: "e2e/repo",
      reason: "review_requested",
    },
    meta: { provider: "github", connectorId: "github", reason: "review_requested" },
    hasDetail: true,
  };
  const inbox = join(dataDir, "sessions", "inbox");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(
    join(inbox, "events.jsonl"),
    `${JSON.stringify({ v: 1, op: "upsert", at: now, item })}\n`,
  );
  writeFileSync(
    join(inbox, "state.json"),
    JSON.stringify({ v: 1, items: {} }, null, 1),
  );
}

/* ------------------------------- mock 模型 ------------------------------- */

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
};
const lastUserTextOf = (body) => {
  const users = Array.isArray(body.messages)
    ? body.messages.filter((message) => message.role === "user")
    : [];
  return textOf(users.at(-1)?.content);
};
const toolNamesOf = (body) =>
  Array.isArray(body.tools)
    ? body.tools
        .map((tool) => tool?.function?.name)
        .filter((name) => typeof name === "string")
    : [];

const REPLY_TEXT = "已定位问题：请检查登录回调里的跳转分支，并补一条回归测试。";
const SESSION_TITLE = "修复登录跳转";

function startMockProvider() {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        body = { raw };
      }
      requests.push(body);
      // 会话标题 one-shot 不带 tools；主对话请求带完整工具表
      const replyText = toolNamesOf(body).length === 0 ? SESSION_TITLE : REPLY_TEXT;
      const model = typeof body.model === "string" ? body.model : "mock-model";
      const id = `chatcmpl-${requests.length}`;
      const chunk = (delta, finish, usage) => ({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(
        `data: ${JSON.stringify(
          chunk({ role: "assistant", content: replyText }, null),
        )}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify(
          chunk({}, "stop", {
            prompt_tokens: 100,
            completion_tokens: 10,
            total_tokens: 110,
          }),
        )}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({
        server,
        requests,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      });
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
  page.on("console", (m) => {
    if (m.type() === "error") console.error(`[renderer:error] ${m.text()}`);
  });
  page.on("pageerror", (e) => console.error(`[renderer:pageerror] ${String(e)}`));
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
    await page.getByRole("button", { name: "知道了", exact: true }).click({
      timeout: 1200,
    });
    await sleep(400);
  } catch {
    /* 未弹 */
  }
  return { app, page };
}

async function injectMockModel(page, baseUrl) {
  const injected = await page.evaluate(async ({ baseUrl }) => {
    const invoke = window.kovaHost.invoke;
    const call = async (payload) => {
      const res = await invoke("pi_request", { payload, timeoutMs: 30000 });
      if (!res || res.ok !== true) throw new Error(res?.error ?? "invoke failed");
      return JSON.parse(res.value);
    };
    const added = await call({
      type: "add_custom_provider",
      name: "mock",
      baseUrl,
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
    const model = await call({
      type: "set_model",
      provider: added.provider,
      modelId: "mock-model",
    });
    return { added, model };
  }, { baseUrl });
  assert(injected?.added?.provider, "mock provider injection failed");
  return injected;
}

async function listInboxViaSidecar(page) {
  return page.evaluate(async () => {
    const res = await window.kovaHost.invoke("pi_request", {
      payload: { type: "list_inbox", filter: { tab: "all" } },
      timeoutMs: 15000,
    });
    if (!res || res.ok !== true) return null;
    const parsed = JSON.parse(res.value);
    return {
      items: Array.isArray(parsed.items) ? parsed.items : [],
      counts: parsed.counts ?? {},
    };
  });
}

async function waitForTaskItem(page, timeoutMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const inbox = await listInboxViaSidecar(page);
    const task = inbox?.items?.find((item) => item.kind === "task") ?? null;
    if (task) return task;
    await sleep(500);
  }
  throw new Error("timed out waiting for inbox task item");
}

function checkPrereqs() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) {
    fail("bun not found as an absolute path (set BUN_BIN); sidecar runs from source");
  }
}

async function run() {
  checkPrereqs();
  await ensureDevServer();
  ensureElectronMain();

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-inbox-task-data-"));
  const shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-inbox-task-shots-"));
  seedInbox(dataDir);
  let shotIndex = 0;
  const shot = async (page, name) => {
    shotIndex += 1;
    await page.screenshot({
      path: join(shotsDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`),
    });
  };

  const mock = await startMockProvider();
  console.log(`[e2e] data: ${dataDir}`);
  console.log(`[e2e] shots: ${shotsDir}`);
  console.log(`[e2e] mock: ${mock.baseUrl}`);

  let app = null;
  let ok = false;
  try {
    ({ app } = await launch(dataDir));
    const page = await app.firstWindow();
    await injectMockModel(page, mock.baseUrl);
    await sleep(800);

    // 选模型（新数据目录首启需要；已选中则跳过）
    try {
      await page.getByText("请选择模型", { exact: true }).first().click({ timeout: 3000 });
      await sleep(600);
      await page.getByText("Mock Model", { exact: true }).last().click({ timeout: 3000 });
      await sleep(700);
    } catch {
      /* 已绑定模型 */
    }

    // 进入收件箱，点开种子外部事项
    await page.getByText("收件箱", { exact: true }).first().click();
    await sleep(1500);
    const row = page.locator(`[data-inbox-group="${EXTERNAL_GROUP_KEY}"]`);
    await row.waitFor({ timeout: 20_000 });
    await shot(page, "inbox-external");
    await row.click();
    await page
      .getByRole("button", { name: "交给 Agent", exact: true })
      .first()
      .waitFor({ timeout: 15_000 });
    console.log("[e2e] external item detail opened");

    // 交给 Agent（send 模式：建新会话 + 自动发送）
    await page.getByRole("button", { name: "交给 Agent", exact: true }).first().click();
    console.log("[e2e] clicked 交给 Agent");
    await sleep(1200);
    await shot(page, "after-send-to-agent");

    // 等 mock 收到主对话请求（最后一条 user 文本应含事项芯片/指令）
    const deadline = Date.now() + 30_000;
    let mainRequest = null;
    while (Date.now() < deadline) {
      mainRequest =
        mock.requests.find(
          (body) =>
            toolNamesOf(body).length > 0 &&
            /修复登录跳转|inbox/i.test(lastUserTextOf(body)),
        ) ?? null;
      if (mainRequest) break;
      await sleep(400);
    }
    assert(mainRequest, "mock provider did not receive the inbox task prompt");

    // sidecar 轮次收尾后回投 task 条目
    const taskItem = await waitForTaskItem(page);
    assert(
      String(taskItem.title ?? "").includes("任务完成"),
      `unexpected task title: ${String(taskItem.title)}`,
    );
    assert(
      String(taskItem.summary ?? "").includes("已定位问题"),
      `unexpected task summary: ${String(taskItem.summary)}`,
    );
    assert(
      taskItem.meta?.inboxItemId === EXTERNAL_GROUP_KEY,
      `unexpected inboxItemId: ${JSON.stringify(taskItem.meta)}`,
    );
    console.log("[e2e] task item written to inbox");

    // 收件箱 UI 出现任务行（按会话聚合；待关注里未读）
    await page.getByText("收件箱", { exact: true }).first().click();
    await sleep(1500);
    const taskRow = page.locator('[data-inbox-group^="session:"]').first();
    await taskRow.waitFor({ timeout: 15_000 });
    // 行只展示会话标题，最终回复在 tooltip（title）与详情页里
    const rowTitle = await taskRow.locator("[title]").first().getAttribute("title");
    assert(
      String(rowTitle ?? "").includes("已定位问题"),
      `unexpected task row tooltip: ${JSON.stringify(rowTitle)}`,
    );
    await shot(page, "inbox-task-row");

    // 打开任务行：详情含最终回复 + 打开会话
    await taskRow.click();
    await page
      .getByText("最终回复", { exact: true })
      .first()
      .waitFor({ timeout: 15_000 });
    await page
      .getByText("已定位问题", { exact: false })
      .first()
      .waitFor({ timeout: 10_000 });
    await page
      .getByRole("button", { name: "打开会话", exact: true })
      .first()
      .waitFor({ timeout: 10_000 });
    await shot(page, "inbox-task-detail");
    console.log("[e2e] task detail shows final reply");

    // 打开会话：回到聊天视图并看到回复
    await page.getByRole("button", { name: "打开会话", exact: true }).first().click();
    await sleep(1800);
    await page
      .getByText("已定位问题", { exact: false })
      .first()
      .waitFor({ timeout: 15_000 });
    await shot(page, "opened-session");
    console.log("[e2e] opened the task session");
    ok = true;
  } finally {
    try {
      await app?.close();
    } catch {
      /* 已退出 */
    }
    mock.server.close();
    stopDevServer();
    if (ok && !keep) {
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* 清扫失败非致命 */
      }
      console.log(`[e2e] PASS — screenshots: ${shotsDir}`);
    } else {
      console.log(`[e2e] FAIL — kept data: ${dataDir}; screenshots: ${shotsDir}`);
    }
  }
}

run().catch((error) => {
  console.error("[e2e] failed:", error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});

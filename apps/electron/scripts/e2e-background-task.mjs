#!/usr/bin/env node
/**
 * 后台任务真机端到端（隔离数据目录 + 本地 mock 模型 + 真实 Electron 渲染层/sidecar）：
 *   bun run --filter desktop dev   # 另开终端，或让脚本自动拉起
 *   node apps/electron/scripts/e2e-background-task.mjs
 *
 * 不消耗模型额度：本地 OpenAI 兼容 SSE 端点脚本化返回一次 Task(runInBackground)，
 * 子代理延迟 1.2s 完成，随后 owner 会话应自动续一轮报告。
 *
 * 覆盖：
 *  1. 断言后台任务默认开启（get_subagent_settings；不显式写开关）；
 *  2. 真实 UI 发一句 → mock 调 Task runInBackground → 父轮先结束；
 *  3. 子代理完成后报告轮自动出现（assistant 回执可见）；
 *  4. [[task-report]] 哨兵不渲染成用户气泡；
 *  5. 截图落盘（失败保留数据目录与截图）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
const devUrl = process.env.KOVA_DEV_URL ?? "http://localhost:3000";
const keep = process.env.KEEP === "1";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (message) => {
  throw new Error(message);
};
const assert = (cond, message) => {
  if (!cond) fail(message);
};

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

/* ------------------------------- mock 模型 ------------------------------- */

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
};
const messagesOf = (body) =>
  Array.isArray(body.messages) ? body.messages : [];
const systemTextOf = (body) =>
  textOf(messagesOf(body).find((message) => message.role === "system")?.content);
const lastUserTextOf = (body) => {
  const users = messagesOf(body).filter((message) => message.role === "user");
  return textOf(users.at(-1)?.content);
};
const toolTextOf = (body) =>
  messagesOf(body)
    .filter((message) => message.role === "tool")
    .map((message) => textOf(message.content))
    .join("\n");
const isSubagentRequest = (body) =>
  systemTextOf(body).includes("subagent inside the Kova desktop app");

function startMockProvider() {
  const requests = [];
  let subagentCount = 0;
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
      const lastUser = lastUserTextOf(body);
      // 历史里已含第一次 Task 的 "Delegation " 结果：按出现次数区分「第二次
      // 该派发」与「第二次已派发后的慢回复」
      const delegationCount = (toolTextOf(body).match(/Delegation /g) ?? []).length;
      let reply;
      if (isSubagentRequest(body)) {
        subagentCount += 1;
        reply = {
          kind: "text",
          text:
            subagentCount === 1
              ? "bg-report: real-app ok"
              : subagentCount === 3
                ? "bg-report-three: hidden queue ok"
                : "bg-report-two: slow ok",
          delayMs: subagentCount === 1 ? 1_200 : subagentCount === 3 ? 500 : 2_500,
        };
      } else if (lastUser.startsWith("[[task-report]]")) {
        reply = {
          kind: "text",
          text: lastUser.includes("bg-report-three")
            ? "BG-ACK3: 隐藏排队已续轮"
            : lastUser.includes("bg-report-two")
              ? "BG-ACK2: 第二份报告已处理"
              : "BG-ACK: 报告已处理",
        };
      } else if (lastUser.includes("排队隐藏测试") && delegationCount < 3) {
        // 第三阶段：父轮保持运行期间后台报告入队，队列条不应显示内部报告
        reply = {
          kind: "tool",
          name: "Task",
          args: {
            agent: "explorer",
            task: "在后台检查一次工作区并汇报（隐藏排队验证）。",
            runInBackground: true,
          },
        };
      } else if (lastUser.includes("排队隐藏测试")) {
        // 父轮慢回复 5s：窗口内后台报告入队但不显示在队列条
        reply = { kind: "text", text: "父轮慢回复：仍在回复中", delayMs: 5_000 };
      } else if (lastUser.includes("保持运行") && delegationCount < 2) {
        // 第二阶段：再派一个后台任务（历史里的第一次 Delegation 不算本轮）
        reply = {
          kind: "tool",
          name: "Task",
          args: {
            agent: "explorer",
            task: "在后台再检查一次工作区并汇报。",
            runInBackground: true,
          },
        };
      } else if (delegationCount > 0) {
        reply = lastUser.includes("保持运行")
          ? // 第二阶段父轮保持运行 8s，e2e 有时间点 Composer 的停止按钮
            { kind: "text", text: "慢回复：仍在工作中", delayMs: 8_000 }
          : { kind: "text", text: "已启动后台任务，本轮先结束" };
      } else {
        reply = {
          kind: "tool",
          name: "Task",
          args: {
            agent: "explorer",
            task: "在后台检查工作区并汇报。",
            runInBackground: true,
          },
        };
      }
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
      const write = () => {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        if (reply.kind === "tool") {
          res.write(
            `data: ${JSON.stringify(
              chunk(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_${requests.length}`,
                      type: "function",
                      function: { name: reply.name, arguments: JSON.stringify(reply.args) },
                    },
                  ],
                },
                null,
              ),
            )}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify(
              chunk({}, "tool_calls", {
                prompt_tokens: 100,
                completion_tokens: 10,
                total_tokens: 110,
              }),
            )}\n\n`,
          );
        } else {
          res.write(
            `data: ${JSON.stringify(chunk({ role: "assistant", content: reply.text }, null))}\n\n`,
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
        }
        res.write("data: [DONE]\n\n");
        res.end();
      };
      if (reply.delayMs) setTimeout(write, reply.delayMs);
      else write();
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
      });
    });
  });
}

/* -------------------------------- 应用启动 -------------------------------- */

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
  for (let i = 0; i < 180; i += 1) {
    if (await reachable()) {
      console.log("[e2e] next dev ready");
      return;
    }
    await sleep(1000);
  }
  fail(`next dev did not become reachable at ${devUrl} within 180s`);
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
  if (existsSync(join(electronDir, "dist", "main.cjs"))) return;
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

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
      KOVA_NO_CRASH_DIALOG: "1",
    },
    timeout: 60_000,
  });
  const page = await app.firstWindow({ timeout: 60_000 });
  const consoleErrors = [];
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300));
  });
  page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`));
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
  return { app, page, consoleErrors };
}

async function piRequest(page, payload, timeoutMs = 30_000) {
  return page.evaluate(
    async ({ payload, timeoutMs }) => {
      const res = await window.kovaHost.invoke("pi_request", { payload, timeoutMs });
      if (!res || res.ok !== true) throw new Error(res?.error ?? "invoke failed");
      return JSON.parse(res.value);
    },
    { payload, timeoutMs },
  );
}

async function injectMockModel(page, baseUrl) {
  const added = await piRequest(page, {
    type: "add_custom_provider",
    name: "mock",
    baseUrl,
    apiKey: "test-key",
    api: "openai-chat",
    models: [{ id: "mock-model", name: "Mock Model", contextWindow: 200_000, maxTokens: 8_192 }],
  });
  assert(added?.provider, "mock provider injection failed");
  await piRequest(page, { type: "set_model", provider: added.provider, modelId: "mock-model" });
  // 后台任务现在默认开启：这里不写设置，直接断言默认值（隔离数据目录 = 无历史 kv）。
  const settings = await piRequest(page, { type: "get_subagent_settings" });
  assert(
    settings?.settings?.backgroundTasksEnabled === true,
    "background tasks default is not enabled",
  );
  return added;
}

/* --------------------------------- 主流程 --------------------------------- */

async function run() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) fail("bun not found as an absolute path (set BUN_BIN)");
  await ensureDevServer();
  ensureElectronMain();

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-bg-task-data-"));
  const shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-bg-task-shots-"));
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
    const launched = await launch(dataDir);
    app = launched.app;
    const page = launched.page;

    await injectMockModel(page, mock.baseUrl);
    await sleep(800);

    // 首启模型选择（已记住时跳过）
    try {
      await page.getByText("请选择模型", { exact: true }).first().click({ timeout: 4000 });
      await sleep(600);
      await page.getByText("Mock Model", { exact: true }).last().click({ timeout: 4000 });
      await sleep(700);
    } catch {
      console.log("[e2e] model picker skipped (already selected)");
    }

    // 真实 UI 发送：mock 会回 Task(runInBackground)
    await page.evaluate(() => {
      const cm = document.querySelector(".cm-content");
      if (cm instanceof HTMLElement) cm.focus();
    });
    await page.waitForTimeout(300);
    const editor = page.locator(".cm-content").first();
    if ((await editor.count()) > 0) await editor.click();
    else await page.locator('[contenteditable="true"]').first().click();
    await page.keyboard.type("启动一个后台任务", { delay: 12 });
    await page.waitForTimeout(300);
    await page.keyboard.press("Enter");

    // 1) 父轮先结束：出现「已启动后台任务，本轮先结束」
    await page
      .getByText("已启动后台任务，本轮先结束", { exact: false })
      .first()
      .waitFor({ timeout: 90_000 });
    await shot(page, "parent-turn-done");

    // 2) 子代理完成 → 报告轮自动续跑：出现回执
    await page
      .getByText("BG-ACK: 报告已处理", { exact: false })
      .first()
      .waitFor({ timeout: 90_000 });
    await shot(page, "report-turn");

    // 3) 哨兵不得渲染成用户气泡
    const sentinelVisible = await page
      .getByText("[[task-report]]", { exact: false })
      .count();
    assert(sentinelVisible === 0, "[[task-report]] sentinel leaked into the UI");

    // 4) mock 侧确实收到了报告轮请求
    const reportRequests = mock.requests.filter((body) =>
      lastUserTextOf(body).startsWith("[[task-report]]"),
    );
    assert(reportRequests.length >= 1, "mock never received the [[task-report]] turn");
    assert(
      reportRequests.some((body) => lastUserTextOf(body).includes("bg-report: real-app ok")),
      "report turn did not carry the subagent report",
    );

    const bodyText = await page.evaluate(() => document.body.innerText);
    assert(bodyText.includes("BG-ACK: 报告已处理"), "report ack missing from rendered chat");
    assert(bodyText.includes("已启动后台任务"), "parent turn text missing from rendered chat");

    // 5) 第二阶段：Stop 当前轮不杀后台任务，并提示还剩几个在跑
    const editor2 = page.locator(".cm-content").first();
    await editor2.click();
    await page.keyboard.type("再启动一个后台任务并保持运行", { delay: 12 });
    await page.keyboard.press("Enter");
    // 父轮进入 8s 慢回复（Task 已派发），此时点 Composer 的停止按钮
    {
      const deadline = Date.now() + 20_000;
      while (
        Date.now() < deadline &&
        !mock.requests.some(
          (body) =>
            lastUserTextOf(body).includes("保持运行") &&
            (toolTextOf(body).match(/Delegation /g)?.length ?? 0) >= 2,
        )
      ) {
        await sleep(200);
      }
      assert(
        mock.requests.some(
          (body) =>
            lastUserTextOf(body).includes("保持运行") &&
            (toolTextOf(body).match(/Delegation /g)?.length ?? 0) >= 2,
        ),
        "second Task was not dispatched",
      );
    }
    const cancelBtn = page.locator(".aui-composer-cancel").first();
    await cancelBtn.waitFor({ timeout: 15_000 });
    await cancelBtn.click();
    // 停止提示：还有 1 个后台任务在运行
    await page
      .getByText("还有 1 个后台任务在运行", { exact: false })
      .first()
      .waitFor({ timeout: 8_000 });
    await shot(page, "stop-hint");

    // 停止后后台任务不受影响：第二份报告仍然回投
    await page
      .getByText("BG-ACK2: 第二份报告已处理", { exact: false })
      .first()
      .waitFor({ timeout: 60_000 });
    const bodyText2 = await page.evaluate(() => document.body.innerText);
    assert(bodyText2.includes("BG-ACK2"), "report turn after Stop missing");
    assert(
      bodyText2.includes("还有 1 个后台任务在运行") ||
        bodyText2.includes("BG-ACK2"),
      "stop hint / post-stop report missing",
    );
    await shot(page, "stop-then-report");

    // 5b) 第三阶段：父轮正在回复时后台报告入队 —— 队列条不得出现「后台任务已结束」；
    // 父轮自然结束后仍应自动续轮处理报告。
    await page.locator(".cm-content").first().click();
    await page.keyboard.type("排队隐藏测试：后台检查并保持父轮运行", { delay: 12 });
    await page.keyboard.press("Enter");
    {
      const deadline = Date.now() + 20_000;
      while (
        Date.now() < deadline &&
        !mock.requests.some(
          (body) =>
            lastUserTextOf(body).includes("排队隐藏测试") &&
            (toolTextOf(body).match(/Delegation /g)?.length ?? 0) >= 3,
        )
      ) {
        await sleep(200);
      }
      assert(
        mock.requests.some(
          (body) =>
            lastUserTextOf(body).includes("排队隐藏测试") &&
            (toolTextOf(body).match(/Delegation /g)?.length ?? 0) >= 3,
        ),
        "third Task was not dispatched",
      );
    }
    // 子代理 500ms 后完成、报告已入队；父轮 5s 慢回复仍在跑。
    await sleep(2_000);
    const queueBar = page.locator('[data-slot="aui-prompt-queue-bar"]');
    const queueHidden =
      (await queueBar.count()) === 0 ||
      (await queueBar.first().getAttribute("aria-hidden")) === "true";
    assert(queueHidden, "hidden background report leaked into prompt queue bar");
    const queueBarText =
      (await queueBar.count()) > 0 ? await queueBar.first().innerText() : "";
    assert(
      !queueBarText.includes("后台任务已结束"),
      "background report row rendered in queue while parent reply is running",
    );
    await shot(page, "queue-hidden-while-busy");
    // 父轮自然结束后报告自动续轮，无需用户操作
    await page
      .getByText("BG-ACK3: 隐藏排队已续轮", { exact: false })
      .first()
      .waitFor({ timeout: 45_000 });
    await shot(page, "auto-continue-after-hidden-queue");
    await shot(page, "final");

    // 6) 打开子智能体面板，截图核对面板对话/Composer 的 UI（与主对话同构）。
    // 一行式 Task 行：主标题「子智能体」+ 蓝色 agent 名（primaryAsLink）。
    // 停止后的轮会把过程收进「本轮过程」，先展开再点最后一行。
    const row = page
      .getByText("子智能体", { exact: true })
      .last();
    if (!(await row.isVisible().catch(() => false))) {
      const processSummary = page.getByText("本轮过程", { exact: true }).last();
      if (await processSummary.count()) {
        await processSummary.click().catch(() => undefined);
        await page.waitForTimeout(500);
      }
    }
    await row.click();
    await page.getByPlaceholder("继续对话…").waitFor({ timeout: 15_000 });
    await shot(page, "subagent-panel");
    console.log(`[e2e] mock requests: ${mock.requests.length}`);
    console.log(`[e2e] report turns: ${reportRequests.length}`);
    console.log(`[e2e] renderer errors: ${JSON.stringify(launched.consoleErrors.slice(0, 8))}`);
    ok = true;
  } finally {
    try {
      await app?.close();
    } catch {
      /* 已退出 */
    }
    mock.server.close();
    stopDevServer();
    if (ok) {
      if (!keep) {
        try {
          rmSync(dataDir, { recursive: true, force: true });
        } catch {
          /* 清扫失败非致命 */
        }
      }
      // KEEP=1 只是保留现场，不代表失败：成功时也必须打印 PASS。
      console.log(
        `[e2e] PASS — screenshots: ${shotsDir}${keep ? `; data: ${dataDir}` : ""}`,
      );
    } else {
      console.log(`[e2e] FAIL — kept data: ${dataDir}; shots: ${shotsDir}`);
    }
  }
}

run().catch((error) => {
  console.error("[e2e] failed:", error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});

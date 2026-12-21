#!/usr/bin/env node
/**
 * 输入框上方状态胶囊的真机端到端（隔离数据目录 + 本地 mock 模型 + 真实
 * Electron 渲染层/sidecar）：2026-12 胶囊化后，原快速查看的「进度 /
 * 后台任务 / 子智能体」三区收进 composer 上方的两枚胶囊，本脚本验证迁移
 * 后的完整链路。
 *
 *   node apps/electron/scripts/e2e-task-capsules.mjs
 *
 * 不消耗模型额度：本地 OpenAI 兼容 SSE 端点脚本化返回 TodoWrite /
 * Task(runInBackground)。
 *
 * 覆盖：
 *  1. 空会话不出现任何胶囊；
 *  2. TodoWrite → 「进度 1/3」胶囊出现，popover 行齐全，点行跳活动面板（计划小节）；
 *  3. Task(runInBackground) → 「后台」胶囊出现（运行中 aria 与原 header
 *     徽标同口径），子代理完成后翻「已结束」，popover 里子智能体分组显示
 *     终态行；
 *  4. 快速查看卡不再包含这三个分区（进度/后台任务/子智能体）；
 *  5. 截图落盘（失败保留数据目录与截图）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
const assistantToolNamesOf = (body) =>
  messagesOf(body)
    .filter((message) => message.role === "assistant" && Array.isArray(message.tool_calls))
    .flatMap((message) => message.tool_calls.map((tc) => tc?.function?.name));
const isSubagentRequest = (body) =>
  systemTextOf(body).includes("subagent inside the Kova desktop app");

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
      const lastUser = lastUserTextOf(body);
      const toolNames = assistantToolNamesOf(body);
      let reply;
      if (isSubagentRequest(body)) {
        // 子代理本身：慢一点完成，给「运行中」胶囊留出可断言的窗口
        reply = { kind: "text", text: "capsule-sub: 后台检查完成", delayMs: 3_500 };
      } else if (lastUser.startsWith("[[task-report]]")) {
        reply = { kind: "text", text: "CAPSULE-ACK: 报告已处理" };
      } else if (lastUser.includes("任务清单") && !toolNames.includes("TodoWrite")) {
        // 第一阶段：1 完成 + 1 进行中（带 activeForm）+ 1 待办
        reply = {
          kind: "tool",
          name: "TodoWrite",
          args: {
            todos: [
              { content: "搭建页面骨架", status: "completed", priority: "medium" },
              {
                content: "实现数据层",
                status: "in_progress",
                priority: "high",
                activeForm: "正在实现数据层",
              },
              { content: "补齐测试", status: "pending", priority: "low" },
            ],
          },
        };
      } else if (lastUser.includes("任务清单")) {
        reply = { kind: "text", text: "TODO_ACK: 清单已建立" };
      } else if (lastUser.includes("后台子任务") && !toolNames.includes("Task")) {
        reply = {
          kind: "tool",
          name: "Task",
          args: {
            agent: "explorer",
            description: "胶囊链路核查",
            task: "在后台检查一次工作区并汇报。",
            runInBackground: true,
          },
        };
      } else {
        // Task 已在历史里：父轮先结束（后台子代理稍后回投报告）
        reply = { kind: "text", text: "CAPSULE-TASK-STARTED: 父轮先结束" };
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
      const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
      resolvePromise({ server, baseUrl, requests });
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
  return added;
}

async function sendPrompt(page, text) {
  await page.evaluate(() => {
    const cm = document.querySelector(".cm-content");
    if (cm instanceof HTMLElement) cm.focus();
  });
  await page.waitForTimeout(300);
  const editor = page.locator(".cm-content").first();
  if ((await editor.count()) > 0) await editor.click();
  else await page.locator('[contenteditable="true"]').first().click();
  await page.keyboard.type(text, { delay: 12 });
  await page.waitForTimeout(300);
  await page.keyboard.press("Enter");
}

/* --------------------------------- 主流程 --------------------------------- */

async function run() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) fail("bun not found as an absolute path (set BUN_BIN)");
  await ensureDevServer();
  ensureElectronMain();

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-task-capsules-data-"));
  const shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-task-capsules-shots-"));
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
    let launched = await launch(dataDir);
    app = launched.app;
    let page = launched.page;
    const capsules = page.locator('[data-slot="composer-task-capsules"]');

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

    // 1) 空会话：胶囊行容器在（0fr 折叠）但没有任何胶囊按钮
    await sleep(600);
    const initialPills = await capsules.locator("button").count();
    assert(initialPills === 0, `fresh session should have no capsules, got ${initialPills}`);

    // 2) TodoWrite → 进度胶囊出现（1/3），popover 行齐全
    await sendPrompt(page, "先建一个任务清单");
    // 发送确实到达 mock（否则后面全是空转）
    for (let i = 0; i < 60; i += 1) {
      if (mock.requests.length > 0) break;
      await sleep(500);
    }
    assert(mock.requests.length > 0, "prompt never reached the mock provider");
    try {
      await capsules.getByText("正在处理", { exact: true }).first().waitFor({ timeout: 90_000 });
    } catch (error) {
      // 失败现场：容器/DOM/console/mock 侧全量转储，便于定位断在哪一层
      await shot(page, "FAIL-todo-capsule-missing");
      const capsuleHtml = await page.evaluate(() => {
        const el = document.querySelector('[data-slot="composer-task-capsules"]');
        return el ? el.outerHTML.slice(0, 1200) : "(capsules container missing)";
      });
      const composerMissing = await page.locator(".cm-content").count();
      console.log(`[e2e] dump: capsules=${capsuleHtml}`);
      console.log(`[e2e] dump: cm-content count=${composerMissing}`);
      console.log(`[e2e] dump: mock requests=${mock.requests.length}`);
      console.log(`[e2e] dump: consoleErrors=${JSON.stringify(launched.consoleErrors.slice(0, 12))}`);
      throw error;
    }
    await capsules.getByText("1/3", { exact: true }).first().waitFor({ timeout: 15_000 });
    await shot(page, "todo-capsule");
    await capsules.getByText("正在处理", { exact: true }).first().click();
    // 行文本断言限定在 popover 内：右侧活动面板的计划小节会同时渲染同名行
    const todoPop = page.locator('[data-slot="popover-content"]');
    await todoPop.getByText("正在实现数据层", { exact: true }).waitFor({ timeout: 6_000 });
    await todoPop.getByText("补齐测试", { exact: true }).waitFor({ timeout: 6_000 });
    await shot(page, "todo-capsule-popover");
    // 点行跳活动面板（计划小节）：popover 关闭
    await todoPop.getByText("补齐测试", { exact: true }).first().click();
    await sleep(600);
    const todoExpanded = await capsules
      .getByRole("button", { name: /正在处理/ })
      .first()
      .getAttribute("aria-expanded");
    assert(todoExpanded === "false", "todo capsule popover did not close after row click");

    // 3) Task(runInBackground) → 后台胶囊运行中（aria 与原 header 徽标同口径）
    await sendPrompt(page, "再派一个后台子任务");
    await page
      .getByText("CAPSULE-TASK-STARTED: 父轮先结束", { exact: false })
      .first()
      .waitFor({ timeout: 90_000 });
    await page
      .locator('[aria-label="1 个后台任务运行中"]')
      .first()
      .waitFor({ timeout: 30_000 });
    await shot(page, "background-capsule-running");

    // 4) 子代理完成 → 报告轮回投；胶囊翻「已结束」
    await page
      .getByText("CAPSULE-ACK: 报告已处理", { exact: false })
      .first()
      .waitFor({ timeout: 90_000 });
    await capsules.getByText("已结束", { exact: true }).first().waitFor({ timeout: 30_000 });
    await shot(page, "background-capsule-done");

    // 5) 后台胶囊 popover：一级菜单「子智能体 / 后台命令」，二级在右侧 flyout 展开
    await capsules.getByRole("button", { name: "已结束" }).first().click();
    const bgPop = page.locator('[data-slot="popover-content"]');
    await bgPop.getByText("后台任务", { exact: true }).first().waitFor({ timeout: 6_000 });
    // 默认只显示一级分组；点击分组后右侧二级面板才展开
    const subGroup = bgPop.getByRole("button", { name: /子智能体/ }).first();
    await subGroup.waitFor({ timeout: 6_000 });
    await subGroup.click();
    const subPop = page.locator(
      '[data-slot="popover-content"][data-capsule-sub="subagents"]',
    );
    try {
      await subPop.getByText(/Explorer · 胶囊链路核查/).first().waitFor({ timeout: 6_000 });
    } catch (error) {
      await shot(page, "FAIL-bg-popover-row");
      const popText = await subPop.innerText().catch(() => "(no submenu)");
      const parentText = await bgPop.innerText().catch(() => "(no popover)");
      console.log(`[e2e] dump: parent popover text=${JSON.stringify(parentText)}`);
      console.log(`[e2e] dump: sub popover text=${JSON.stringify(popText)}`);
      throw error;
    }
    await subPop.getByText(/已完成 \d+s/).first().waitFor({ timeout: 6_000 });
    await shot(page, "background-capsule-popover");
    await page.keyboard.press("Escape"); // 先收二级
    await sleep(200);
    await page.keyboard.press("Escape"); // 再收一级
    await sleep(300);

    // 6) 快速查看卡不再包含这三个分区（已迁胶囊）
    await page.getByRole("button", { name: "快速查看" }).first().click();
    const quickCard = page.locator('[data-slot="quick-view-card"]');
    await quickCard.waitFor({ timeout: 6_000 });
    const quickText = await quickCard.innerText();
    assert(!quickText.includes("后台任务"), "quick view still shows the background tasks section");
    assert(!quickText.includes("子智能体"), "quick view still shows the subagents section");
    assert(!quickText.includes("1/3"), "quick view still shows the todo section");
    await shot(page, "quick-view-without-sections");
    await page.keyboard.press("Escape");

    // 7) 重启（清空内存 run store / 后台台账）→ 历史会话仍要显示胶囊：
    //    进度走 sidecar 转录水合；子智能体走消息流历史重建（旧会话兜底）
    console.log("[e2e] stage 7: relaunch for history capsules");
    await app.close();
    app = null;
    launched = await launch(dataDir);
    app = launched.app;
    const page2 = launched.page;
    const capsules2 = page2.locator('[data-slot="composer-task-capsules"]');
    // 打开刚才的历史会话（侧栏任务名 = 首条用户消息）
    const sessionRow = page2.getByText("先建一个任务清单", { exact: true }).first();
    await sessionRow.waitFor({ timeout: 30_000 });
    await sessionRow.click();
    // 历史 todo 水合 + 历史委派重建 → 「进度 1/3」与「已结束」胶囊出现
    await capsules2.getByText("1/3", { exact: true }).first().waitFor({ timeout: 30_000 });
    await capsules2.getByText("已结束", { exact: true }).first().waitFor({ timeout: 15_000 });
    await shot(page2, "history-capsules");
    await capsules2.getByRole("button", { name: "已结束" }).first().click();
    const bgPop2 = page2.locator('[data-slot="popover-content"]');
    await bgPop2.getByText("后台任务", { exact: true }).first().waitFor({ timeout: 6_000 });
    await bgPop2.getByRole("button", { name: /子智能体/ }).first().click();
    const subPop2 = page2.locator(
      '[data-slot="popover-content"][data-capsule-sub="subagents"]',
    );
    const historyRow = subPop2
      .locator("button", { hasText: /explorer · 胶囊链路核查/i })
      .first();
    await historyRow.waitFor({ timeout: 6_000 });
    assert(
      (await historyRow.innerText()).includes("已结束"),
      "history subagent row should show 已结束",
    );
    assert(await historyRow.isEnabled(), "history subagent row should be clickable (parsed id)");
    await shot(page2, "history-capsules-popover");
    await page2.keyboard.press("Escape");
    await sleep(200);
    await page2.keyboard.press("Escape");

    console.log(`[e2e] mock requests: ${mock.requests.length}`);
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

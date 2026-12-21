#!/usr/bin/env node
/**
 * bash 短 yield 自动转后台真机端到端（隔离数据目录 + 本地 mock 模型 + 真实
 * Electron 渲染层 / 主进程 / sidecar）：
 *   bun run --filter desktop dev   # 另开终端，或让脚本自动拉起
 *   node apps/electron/scripts/e2e-bash-yield.mjs
 *
 * 不消耗模型额度：mock 模型先让主代理调一条 30s 的 bash（不传 timeout /
 * runInBackground）。验证真实宿主默认等 15s 后把进程转后台并返回 taskId，
 * 本轮继续走 task_output → task_stop → 收尾；随后再验证快命令仍在窗口内
 * 正常返回、不返回 taskId。
 *
 * 隔离纪律：必须同时设 KOVA_DATA_DIR + KOVA_CREDENTIALS_FILE（脚本内部设置）。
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
const messagesOf = (body) => (Array.isArray(body.messages) ? body.messages : []);
const systemTextOf = (body) =>
  messagesOf(body)
    .filter((message) => message.role === "system")
    .map((message) => textOf(message.content))
    .join("\n");
const lastUserTextOf = (body) => {
  const users = messagesOf(body).filter((message) => message.role === "user");
  return textOf(users.at(-1)?.content);
};
const toolTextOf = (body) =>
  messagesOf(body)
    .filter((message) => message.role === "tool")
    .map((message) => textOf(message.content))
    .join("\n");
const assistantToolNamesOf = (body) =>
  messagesOf(body)
    .filter((message) => message.role === "assistant" && Array.isArray(message.tool_calls))
    .flatMap((message) => message.tool_calls)
    .map((call) => call?.function?.name)
    .filter(Boolean);

function startMockProvider() {
  const requests = [];
  let backgroundTaskId = 0;
  const decide = (body) => {
    const messages = messagesOf(body);
    const last = messages.at(-1);
    const lastUser = lastUserTextOf(body);
    const systemText = systemTextOf(body);
    // 标题总结 / 压缩等旁路请求只回文本，避免被误判成主对话
    if (
      systemText.includes("生成简短会话标题") ||
      lastUser.startsWith("User Prompt:")
    ) {
      return { kind: "text", text: "Bash Yield E2E" };
    }
    if (last?.role === "tool") {
      const toolText = textOf(last.content);
      if (toolText.includes("still running after 15s")) {
        const matched = toolText.match(/taskId=(\d+)/);
        if (matched) backgroundTaskId = Number(matched[1]);
        if (backgroundTaskId > 0) {
          // 带 waitMs 走一遍真实 wait 路径：30s 命令仍会以 running 返回；
          // 留 6s 窗口让 UI 断言快速查看/徽标能看到运行中的后台任务
          return {
            kind: "tool",
            name: "task_output",
            args: { taskId: backgroundTaskId, waitMs: 6_000 },
          };
        }
        return { kind: "text", text: "E2E_ERROR: missing taskId in yield result" };
      }
      if (
        backgroundTaskId > 0 &&
        toolText.includes("yield-start") &&
        toolText.includes("[still running]")
      ) {
        return { kind: "tool", name: "task_stop", args: { taskId: backgroundTaskId } };
      }
      if (backgroundTaskId > 0 && toolText.includes("killed")) {
        return { kind: "text", text: "BASH_YIELD_ACK: 自动转后台并停止成功" };
      }
      if (toolText.includes("quick-e2e")) {
        return { kind: "text", text: "BASH_QUICK_ACK: 正常返回" };
      }
      return {
        kind: "text",
        text: `UNEXPECTED_TOOL_RESULT: ${toolText.slice(0, 200)}`,
      };
    }
    if (lastUser.includes("长构建")) {
      return {
        kind: "tool",
        name: "bash",
        args: { command: "echo yield-start; sleep 30; echo yield-done" },
      };
    }
    if (lastUser.includes("快命令")) {
      return {
        kind: "tool",
        name: "bash",
        args: { command: "echo quick-e2e" },
      };
    }
    return { kind: "text", text: "E2E_UNEXPECTED_USER" };
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            {
              id: "mock-model",
              object: "model",
              owned_by: "e2e",
              context_window: 200_000,
              max_tokens: 8_192,
            },
          ],
        }),
      );
      return;
    }
    if (!(req.method === "POST" && url.pathname.endsWith("/chat/completions"))) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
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
      const reply = decide(body);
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
      // 清掉测试缝，验证生产默认 15s 窗口
      PI_BASH_YIELD_MS: "",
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
  const composer = page.locator(".cm-content").first();
  await composer.waitFor({ timeout: 20_000 });
  await composer.click();
  await sleep(200);
  await page.keyboard.type(text, { delay: 10 });
  await sleep(250);
  await page.keyboard.press("Enter");
}

/** 等文本出现；期间若出现 bash 审批卡就点批准（默认 ask 档会挡在工具执行前） */
async function waitForTextWithApproval(page, text, timeoutMs) {
  const target = page.getByText(text, { exact: false }).first();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await target.isVisible().catch(() => false)) return;
    const approval = page.getByRole("button", { name: /批准|仅这一次/ }).first();
    if (await approval.isVisible().catch(() => false)) {
      await approval.click().catch(() => {});
    }
    await sleep(150);
  }
  throw new Error(`timeout waiting for text: ${text}`);
}

/* --------------------------------- 主流程 --------------------------------- */

async function run() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) fail("bun not found as an absolute path (set BUN_BIN)");
  await ensureDevServer();
  ensureElectronMain();

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-bash-yield-data-"));
  const shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-bash-yield-shots-"));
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

    // 1) 长命令：不传 timeout / runInBackground，默认 15s 窗口到点自动转后台
    const longStartedAt = Date.now();
    await sendPrompt(page, "跑一个长构建，验证自动转后台");
    const ackWait = waitForTextWithApproval(
      page,
      "BASH_YIELD_ACK: 自动转后台并停止成功",
      60_000,
    );
    // 15s 后转后台期间：输入框上方的「后台」胶囊必须能看到运行中的命令
    // （2026-12 胶囊化：原 header 徽标 + 快速查看后台分区迁到胶囊，aria 口径不变；
    //  后台命令分组在右侧二级面板：打开胶囊默认就展开运行中的分组 → 断言命令行）
    const bgUiVisible = (async () => {
      const pill = page.locator('[aria-label="1 个后台任务运行中"]').first();
      await pill.waitFor({ timeout: 30_000 });
      await pill.click();
      // 默认只显示一级分组；点击「后台命令」后右侧二级面板才展开
      const bgMenu = page.locator('[data-slot="popover-content"][data-capsule-menu="1"]');
      await bgMenu.getByRole("button", { name: /后台命令/ }).first().click();
      await page
        .locator('[data-slot="popover-content"][data-capsule-sub="commands"]')
        .waitFor({ timeout: 6_000 });
      await page
        .getByText("echo yield-start; sleep 30; echo yield-done", { exact: false })
        .first()
        .waitFor({ timeout: 6_000 });
      // 运行中的命令行必须带显式「停止」按钮（手动停止能力，2026-12 胶囊化后回归）
      const stopCmdBtn = page
        .locator('[data-slot="popover-content"][data-capsule-sub="commands"]')
        .getByRole("button", { name: /停止后台任务/ })
        .first();
      await stopCmdBtn.waitFor({ timeout: 6_000 });
      assert((await stopCmdBtn.innerText()).includes("停止"), "stop button should show text 停止");
      await shot(page, "bg-task-in-capsule");
      await page.keyboard.press("Escape");
      await sleep(150);
      await page.keyboard.press("Escape");
    })();
    await Promise.all([ackWait, bgUiVisible]);
    const longElapsed = Date.now() - longStartedAt;
    assert(longElapsed >= 14_000, `bash yielded too early (${longElapsed}ms)`);
    assert(
      longElapsed < 28_000,
      `bash did not auto-background at 15s (${longElapsed}ms; slept 30s)`,
    );
    await shot(page, "yield-then-stop");

    const allToolText = mock.requests.map(toolTextOf).join("\n");
    assert(
      allToolText.includes("still running after 15s"),
      "host never returned the 15s yield result",
    );
    assert(
      allToolText.includes("converted to background task"),
      "yield result did not include background task info",
    );
    assert(
      !allToolText.includes("timeout after"),
      "stale 'timeout after' copy leaked into the tool result",
    );
    assert(allToolText.includes("yield-start"), "task_output did not return partial output");
    assert(allToolText.includes("[still running]"), "task_output did not report running=true");
    assert(allToolText.includes("killed"), "task_stop did not kill the background task");
    const toolNames = mock.requests.flatMap(assistantToolNamesOf);
    assert(toolNames.includes("task_output"), "model-driven task_output call missing");
    assert(toolNames.includes("task_stop"), "model-driven task_stop call missing");

    const firstToolRequest = mock.requests.find(
      (body) =>
        lastUserTextOf(body).includes("长构建") &&
        Array.isArray(body.tools) &&
        body.tools.length > 0,
    );
    assert(firstToolRequest, "mock never received the first tool-bearing request");
    const sanitizedTools = JSON.stringify(firstToolRequest.tools);
    assert(
      sanitizedTools.includes("wait up to 15s by default"),
      "bash tool description in the model request is stale",
    );
    assert(
      sanitizedTools.includes("remote SSH sessions the foreground timeout defaults to 120s"),
      "remote bash timeout behavior is not described in the model request",
    );
    assert(
      sanitizedTools.includes("Local default 15000"),
      "bash timeout schema description in the model request is stale",
    );

    // 2) 快命令：窗口内退出，正常返回输出与 exitCode，无 taskId
    await sendPrompt(page, "跑一个快命令");
    await waitForTextWithApproval(page, "BASH_QUICK_ACK: 正常返回", 30_000);
    await shot(page, "quick-command");

    const quickToolResults = mock.requests
      .map((body) =>
        messagesOf(body)
          .filter((message) => message.role === "tool")
          .map((message) => textOf(message.content))
          .find((text) => text.includes("quick-e2e")),
      )
      .filter(Boolean);
    assert(quickToolResults.length > 0, "quick bash result missing");
    assert(
      !quickToolResults[0].includes("still running after"),
      "quick command unexpectedly yielded to background",
    );
    assert(
      !/taskId=\d+/.test(quickToolResults[0]),
      "quick command unexpectedly returned a taskId",
    );

    const bodyText = await page.evaluate(() => document.body.innerText);
    assert(bodyText.includes("BASH_YIELD_ACK"), "long-command ack missing from rendered chat");
    assert(bodyText.includes("BASH_QUICK_ACK"), "quick-command ack missing from rendered chat");

    console.log(`[e2e] long-command elapsed: ${longElapsed}ms`);
    console.log(`[e2e] mock requests: ${mock.requests.length}`);
    console.log(`[e2e] tool calls: ${JSON.stringify(toolNames)}`);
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

#!/usr/bin/env node
/**
 * 目标模式 Inbox 闭环 e2e（隔离数据目录 + 本地 mock 模型 + 真实渲染层）。
 *   node apps/electron/scripts/e2e-goal-inbox.mjs
 *   或 bun run --filter kova-electron-main e2e:goal-inbox
 *
 * 不消耗模型额度：本地起一个 OpenAI 兼容 SSE 端点，脚本化返回
 * goal_propose_criteria / 文本；真 Electron、真 sidecar（源码）、真 goal 状态机、
 * 真 Inbox 投影，全部通过真实 DOM 点击驱动。
 *
 * 覆盖：
 *  1. goal 档 + 手动验收标准 + /goal 切换
 *  2. 首个目标 → 模型提案 → 常驻条「待确认标准」
 *  3. Inbox 列表「待确认验收标准」→ 阅读窗标准清单 + 确认/跳过/驳回
 *  4. 阅读窗直接「确认并开始」→ 目标开始执行
 *  5. 目标停下来的状态（mock 原地打转 → 无进展暂停）与「继续」按钮
 *
 * 截图目录打印在结尾；失败保留数据目录与截图，成功时清理数据目录（KEEP=1 保留）。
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

function fail(message) {
  throw new Error(message);
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}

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

/* ------------------------------- mock 模型 ------------------------------- */

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part) =>
        part && part.type === "text" && typeof part.text === "string",
    )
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
      const tools = toolNamesOf(body);
      const lastUser = lastUserTextOf(body);
      let reply;
      if (tools.includes("goal_propose_criteria") && !lastUser.startsWith("[[goal-continue]]")) {
        reply = {
          kind: "tool",
          name: "goal_propose_criteria",
          args: { criteria: ["README 有 API 章节", "pnpm test 全绿"] },
        };
      } else if (tools.length === 0) {
        // 会话标题 one-shot：给一个可读标题
        reply = { kind: "text", text: "README 补全" };
      } else {
        // 续跑轮原地返回同一句话：几轮后触发无进展暂停，截图能拍到「继续」
        reply = { kind: "text", text: "mock ok" };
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
                    function: {
                      name: reply.name,
                      arguments: JSON.stringify(reply.args),
                    },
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
          `data: ${JSON.stringify(
            chunk({ role: "assistant", content: reply.text }, null),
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
      localStorage.setItem(
        "ui.prefs",
        JSON.stringify({ ...prefs, locale: "zh" }),
      );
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

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-goal-data-"));
  const shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-goal-shots-"));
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

    // 选模型
    await page.getByText("请选择模型", { exact: true }).first().click();
    await sleep(600);
    await page.getByText("Mock Model", { exact: true }).last().click();
    await sleep(700);

    // /goal 切档
    const editor = page.locator('[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.type("/goal");
    await sleep(700);
    await page.keyboard.press("Enter");
    await sleep(1200);
    // goal 档无目标态也是胶囊（目标 · 待开始）；点开是单个「目标配置」dialog
    const goalEmptyCapsule = page.locator('[data-slot="aui-goal-capsule"]').first();
    await goalEmptyCapsule.waitFor({ timeout: 10_000 });
    await goalEmptyCapsule.click();
    const goalDialog = page.locator('[data-slot="dialog-content"]').first();
    await goalDialog.waitFor({ timeout: 6_000 });
    assert(
      await goalDialog.getByText("目标配置", { exact: true }).first().isVisible(),
      "goal config dialog not visible",
    );
    await shot(page, "goal-config-dialog");
    // 手动验收标准（同 dialog 内，无嵌套弹层）
    await goalDialog.getByRole("radio", { name: "手动确认", exact: true }).click();
    await sleep(300);
    await goalDialog.getByRole("button", { name: "完成", exact: true }).click();
    await sleep(400);
    console.log("[e2e] goal mode + manual acceptance");

    // 发目标
    await editor.click();
    await page.keyboard.type("把 README 补全");
    await page.keyboard.press("Enter");
    await page
      .getByText("待确认标准", { exact: false })
      .first()
      .waitFor({ timeout: 30_000 });
    await sleep(900);
    await shot(page, "goal-proposed");
    console.log("[e2e] proposed");

    // Inbox（列表行类型标签 = i18n inbox.kind.goal「目标更新」，详情卡标题 = 验收标准（待你确认））
    await page.getByText("收件箱", { exact: true }).first().click();
    await sleep(1500);
    const goalRow = page.getByText("目标更新", { exact: true }).first();
    await goalRow.waitFor({ timeout: 20_000 });
    await shot(page, "inbox-list");
    await goalRow.click();
    await page.waitForTimeout(1500);
    await page
      .getByText("验收标准（待你确认）", { exact: false })
      .first()
      .waitFor({ timeout: 15_000 });
    await shot(page, "inbox-criteria");
    console.log("[e2e] inbox criteria card visible");

    // 阅读窗直接确认
    await page.getByRole("button", { name: "确认并开始", exact: true }).click();
    await page.waitForTimeout(2500);
    await shot(page, "confirmed");
    console.log("[e2e] confirmed from inbox");

    // 回到会话：阅读窗「打开会话」或侧栏会话
    try {
      await page.getByRole("button", { name: /打开会话|查看会话/ }).first().click({
        timeout: 3000,
      });
    } catch {
      try {
        await page
          .locator('[data-slot="aui_thread-list-root"]')
          .getByText("README 补全", { exact: false })
          .first()
          .click({ timeout: 3000 });
      } catch {
        /* 已在会话 */
      }
    }
    await page.waitForTimeout(1000);
    // 确认后进入运行态：目标胶囊（2026-12 胶囊化：运行态从常驻条收进输入框上方胶囊）
    const goalCapsule = page.locator('[data-slot="aui-goal-capsule"]').first();
    await goalCapsule.waitFor({ timeout: 15_000 });
    // mock 原地打转 → 无进展暂停；等它停下来拍「继续」
    let paused = false;
    for (let i = 0; i < 30; i += 1) {
      const text = await goalCapsule.innerText().catch(() => "");
      if (text.includes("已暂停")) {
        paused = true;
        break;
      }
      await sleep(500);
    }
    await shot(page, "goal-paused");
    // 打开目标胶囊 popover：目标全文 + 停因 + 继续/清除操作
    await goalCapsule.click();
    const goalPop = page.locator('[data-slot="popover-content"]').first();
    await goalPop.waitFor({ timeout: 6_000 });
    await goalPop.getByRole("button", { name: /继续/ }).first().waitFor({ timeout: 6_000 });
    await shot(page, "goal-paused-popover");
    console.log(`[e2e] goal ${paused ? "paused (no progress)" : "still running"}`);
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

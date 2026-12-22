#!/usr/bin/env node
/**
 * 审查汇总卡出现时机 E2E（隔离数据目录 + 本地 mock 模型 + 真实渲染层）：
 *   node apps/electron/scripts/e2e-review-summary.mjs
 *   或 bun run --filter kova-electron-main e2e:review-summary
 *
 * 回归目标（2026-12-14）：Agent 的 `code_comment` 行级评论在**任务跑完
 * 之后**才汇总成聊天里的审查卡（与产物卡/检查点卡同口径），不再随着工具调用
 * 流式落地就提前挂出来。
 *
 * 断言：
 *  1. 第一轮工具调用结束、第二次模型请求挂起期间（轮还在跑）：审查卡数量为 0；
 *  2. 本轮收尾后：审查卡出现且只有一张，展开能看到 finding 标题与 P2 徽标。
 *
 * 隔离性同 e2e-crash-recovery：mkdtemp 的 KOVA_DATA_DIR + 同级
 * KOVA_CREDENTIALS_FILE（桌面启动会重建用户级共享凭据镜像，不隔离会覆盖真实
 * 配置）。渲染层复用已跑的 dev server（默认 http://localhost:3108）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
const devPort = Number(process.env.KOVA_E2E_PORT ?? 3108);
const devUrl = process.env.KOVA_DEV_URL ?? `http://localhost:${devPort}`;
const keep = process.env.KEEP === "1";

const PROMPT = "E2E_REVIEW_SUMMARY 请在 src/e2e-review.ts 的第 3 行留一条评论";
const REVIEW_TITLE = "E2E 评论";
const SUMMARY_SELECTOR = '[data-slot="aui_message-review-summary"]';
/** 挂起第二次请求的时长：足够慢机把「运行中」态渲染出来并完成断言 */
const HOLD_RELEASE_TIMEOUT_MS = 60_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (message) => {
  throw new Error(message);
};
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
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
const appVersion = JSON.parse(readFileSync(join(electronDir, "package.json"), "utf8")).version;

async function waitFor(fn, label, timeoutMs = 60_000, intervalMs = 250) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const bodyText = (page) => page.evaluate(() => document.body.innerText);
const containsText = async (page, needle) => (await bodyText(page)).includes(needle);

/**
 * reload 只等 commit：CI 上 Next dev/HMR 偶发 domcontentloaded 迟迟不触发
 * （本步骤曾卡满 90s 超时）；提交后由 composer 等待兜底页面就绪。
 */
async function reloadPage(page) {
  await page.reload({ waitUntil: "commit", timeout: 90_000 });
}

async function reachable(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch {
    return false;
  }
}

let nextProc = null;
async function ensureDevServer() {
  if (await reachable(devUrl)) {
    console.log(`[e2e] reuse dev server: ${devUrl}`);
    return;
  }
  console.log(`[e2e] starting next dev on ${devUrl} ...`);
  nextProc = spawn(
    join(repo, "apps/desktop/node_modules/.bin/next"),
    ["dev", "-p", String(devPort)],
    {
      cwd: join(repo, "apps/desktop"),
      stdio: "inherit",
      detached: process.platform !== "win32",
    },
  );
  for (let i = 0; i < 150; i += 1) {
    if (await reachable(devUrl)) {
      console.log("[e2e] next dev ready");
      return;
    }
    await sleep(1000);
  }
  fail(`next dev not reachable at ${devUrl} within 150s`);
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
    /* already gone */
  }
  nextProc = null;
}

function ensureElectronMain() {
  const out = join(electronDir, "dist", "main.cjs");
  if (existsSync(out)) return;
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

function checkPrereqs() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) fail("bun not found as an absolute path (set BUN_BIN)");
}

function sendSse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}
function chunk(id, created, delta, finishReason = null) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model: "mock-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
    .join("\n");
}

/**
 * 审查场景 mock：
 *  1. 带标记的第一条请求 → 回一个 code_comment 工具调用；
 *  2. 工具执行后的第二次请求 → 先发一段正文（让「运行中」可见），挂起等
 *     releaseReview()，再发最终回答收尾。挂起窗口就是断言「轮中无审查卡」的
 *     观察窗：旧实现会在这里渲染出半成品汇总卡。
 */
function startReviewMock(log = () => {}) {
  const state = { reviewRequests: 0, followRequests: 0, total: 0 };
  let releaseReview;
  const reviewGate = new Promise((resolveGate) => {
    releaseReview = resolveGate;
  });
  const server = createServer(async (req, res) => {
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
              context_window: 128_000,
              max_tokens: 8_192,
            },
          ],
        }),
      );
      return;
    }
    if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = "";
    for await (const part of req) raw += part;
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      /* ignore */
    }
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const systemText = messages
      .filter((m) => m?.role === "system")
      .map((m) => textOf(m.content))
      .join("\n");
    const userText = messages
      .filter((m) => m?.role === "user")
      .map((m) => textOf(m.content))
      .join("\n");
    state.total += 1;

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const created = Math.floor(Date.now() / 1000);
    const id = `chatcmpl-review-${state.total}`;
    sendSse(res, chunk(id, created, { role: "assistant", content: null }));

    // 标题请求：快速纯文本，避免拖慢 UI
    if (systemText.includes("生成简短会话标题") || userText.startsWith("User Prompt:")) {
      sendSse(res, chunk(id, created, { content: "E2E 审查汇总" }));
      sendSse(res, chunk(id, created, {}, "stop"));
      res.end("data: [DONE]\n\n");
      return;
    }

    if (userText.includes("E2E_REVIEW_SUMMARY")) {
      state.reviewRequests += 1;
      if (state.reviewRequests === 1) {
        log("[mock] review request #1 -> code_comment tool call");
        sendSse(
          res,
          chunk(id, created, {
            tool_calls: [
              {
                index: 0,
                id: "call_e2e_review_1",
                type: "function",
                function: {
                  name: "code_comment",
                  arguments: JSON.stringify({
                    file: "src/e2e-review.ts",
                    title: REVIEW_TITLE,
                    body: "这条评论用来验证汇总卡只在任务结束后出现。",
                    startLine: 3,
                    severity: 2,
                  }),
                },
              },
            ],
          }),
        );
        sendSse(res, chunk(id, created, {}, "tool_calls"));
        res.end("data: [DONE]\n\n");
        return;
      }
      state.followRequests += 1;
      if (state.followRequests === 1) {
        log("[mock] review follow-up request -> hold (turn still running)");
        // 先发正文：让「运行中」的消息在断言窗口里确实可见
        sendSse(res, chunk(id, created, { content: "REVIEW-PARTIAL" }));
        // reviewGate 胜出时清掉 60s 超时 timer：否则 losing timer 会把进程
        // 多占几十秒（CI 作业正常退出也会被拖到超时附近）。
        let holdTimer;
        const holdTimeout = new Promise((resolveTimeout) => {
          holdTimer = setTimeout(resolveTimeout, HOLD_RELEASE_TIMEOUT_MS);
        });
        try {
          await Promise.race([reviewGate, holdTimeout]);
        } finally {
          clearTimeout(holdTimer);
        }
        log("[mock] review follow-up request -> finish");
        sendSse(res, chunk(id, created, { content: "REVIEW-DONE" }));
        sendSse(res, chunk(id, created, {}, "stop"));
        res.end("data: [DONE]\n\n");
        return;
      }
    }

    sendSse(res, chunk(id, created, { content: "OK" }));
    sendSse(res, chunk(id, created, {}, "stop"));
    res.end("data: [DONE]\n\n");
  });
  return new Promise((resolveServer) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const baseUrl = `http://127.0.0.1:${address.port}/v1`;
      resolveServer({
        baseUrl,
        state,
        releaseReview,
        close: () =>
          new Promise((r) => {
            const timer = setTimeout(r, 1000);
            timer.unref?.();
            server.closeAllConnections?.();
            server.close(() => {
              clearTimeout(timer);
              r();
            });
          }),
      });
    });
  });
}

async function removeOverlays(page) {
  await page.evaluate(() => {
    for (const el of Array.from(document.querySelectorAll("div.fixed.inset-0"))) {
      const z = getComputedStyle(el).zIndex;
      if (z && Number(z) >= 50) el.remove();
    }
  });
}

/** 启动 Electron + 等首屏 + 跳过引导 */
async function launchUi(dataDir, marker, consoleErrors, onLaunch) {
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
      // E2E 一律走文件主密钥，避免 macOS CI 的 keychain 授权弹窗/挂起
      KOVA_SECRET_BACKEND: "file",
      KOVA_WORKER_BIN: bunBin,
      KOVA_WORKER_ARGS: JSON.stringify(["src/index.ts", marker]),
      KOVA_WORKER_CWD: sidecarDir,
      KOVA_DEV_URL: devUrl,
    },
    timeout: 60_000,
  });
  onLaunch?.(app);
  const page = await app.firstWindow({ timeout: 60_000 });
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300));
  });
  page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`));
  await page.waitForLoadState("domcontentloaded");
  await sleep(1500);
  // 界面语言固定中文：直接写 localStorage 再 reload 会被旧页 beforeunload 的
  // 内存 prefs 落盘覆盖回 "system"（英文 CI 上变英文 UI）；addInitScript 在
  // 每次新文档执行脚本前写入，reload 后也生效。
  await page.addInitScript((version) => {
    try {
      localStorage.setItem("onboarding.completed.v1", "1");
      localStorage.setItem("changelog.seenVersion.v1", version);
      const raw = localStorage.getItem("ui.prefs");
      const prefs = raw ? JSON.parse(raw) : {};
      localStorage.setItem("ui.prefs", JSON.stringify({ ...prefs, locale: "zh" }));
    } catch {
      /* ignore */
    }
  }, appVersion);
  await reloadPage(page);
  await sleep(500);
  const composer = page.locator('[data-slot="aui-cm-input"] .cm-content').last();
  try {
    await composer.waitFor({ state: "visible", timeout: 30_000 });
  } catch {
    /* 下面统一报错并带正文摘要 */
  }
  await removeOverlays(page);
  try {
    await composer.waitFor({ state: "visible", timeout: 5_000 });
  } catch {
    /* 仍不可见则走下面的失败分支 */
  }
  if (!(await composer.isVisible().catch(() => false))) {
    const body = await page
      .evaluate(() => document.body.innerText.slice(0, 400))
      .catch(() => "");
    fail(`composer not found; body=${body}`);
  }
  const uiLang = await page.evaluate(() => document.documentElement.lang).catch(() => "");
  if (!uiLang.toLowerCase().startsWith("zh")) {
    fail(`expected zh-CN UI after locale seed, got "${uiLang}"`);
  }
  return { app, page };
}

async function main() {
  checkPrereqs();
  ensureElectronMain();
  await ensureDevServer();

  const mock = await startReviewMock((line) => console.log(line));
  console.log(`[e2e] review mock: ${mock.baseUrl}`);
  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-review-summary-"));
  const marker = `--e2e-review-summary=${Date.now()}`;
  execFileSync(
    bunBin,
    [join(scriptDir, "e2e-session-control-seed.ts"), dataDir, mock.baseUrl],
    { stdio: "inherit" },
  );

  const consoleErrors = [];
  const launched = { app: undefined };
  try {
    const { page } = await launchUi(dataDir, marker, consoleErrors, (value) => {
      launched.app = value;
    });

    await page.evaluate(() =>
      document.querySelector('[data-slot="aui-cm-input"] .cm-content')?.focus?.(),
    );
    await page.keyboard.type(PROMPT, { delay: 10 });
    await page.keyboard.press("Enter");

    // 等审查工具调用落地、第二次模型请求进入挂起窗口
    await waitFor(() => mock.state.reviewRequests >= 1, "review tool-call request", 60_000, 200);
    await waitFor(() => mock.state.followRequests >= 1, "review follow-up request", 60_000, 200);
    await waitFor(() => containsText(page, "REVIEW-PARTIAL"), "running partial answer", 30_000);
    // 运行中消息已上屏后再等一拍：旧实现会在这里把汇总卡挂出来
    await sleep(1200);

    const duringRun = await page.locator(SUMMARY_SELECTOR).count();
    assert(
      duringRun === 0,
      `review summary must stay hidden while the turn is running (found ${duringRun})`,
    );
    console.log("[e2e] no review summary during the run");

    mock.releaseReview();
    await waitFor(() => containsText(page, "REVIEW-DONE"), "final answer", 30_000);
    await waitFor(
      async () => (await page.locator(SUMMARY_SELECTOR).count()) === 1,
      "review summary after the turn",
      30_000,
    );
    const summary = page.locator(SUMMARY_SELECTOR).first();
    const header = await summary.innerText();
    assert(
      // 汇总卡头是「N 条评论」（原「N 条审查意见」，随工具去 review 化一并改）
      /(1 条评论|1 comment)/u.test(header),
      `review summary header missing count: ${header}`,
    );
    // 展开后才能看到 finding 本体：标题 + P2 徽标。
    // 轮末过程折叠会自动收起并 mark 折叠闸（useFoldToggleGuard 560ms 窗口），
    // 汇总卡刚出现就点会被吞掉；等窗口过去再点。
    await sleep(700);
    await summary.locator("button").first().click();
    await waitFor(
      async () => (await summary.innerText()).includes(REVIEW_TITLE),
      "review finding title",
      15_000,
    );
    const expanded = await summary.innerText();
    assert(expanded.includes("P2"), `review summary missing severity: ${expanded}`);
    console.log("[e2e] review summary appears only after the turn; finding visible");

    console.log("[e2e] ALL PASS");
  } finally {
    try {
      await launched.app?.close();
    } catch (error) {
      console.warn(`[e2e] cleanup app close failed: ${error}`);
    }
    await sleep(300);
    try {
      stopDevServer();
    } catch (error) {
      console.warn(`[e2e] cleanup dev server failed: ${error}`);
    }
    try {
      await mock.close();
    } catch (error) {
      console.warn(`[e2e] cleanup mock failed: ${error}`);
    }
    if (keep) {
      console.log(`[e2e] keep data dir: ${dataDir}`);
    } else {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        try {
          rmSync(dataDir, { recursive: true, force: true });
          break;
        } catch (error) {
          if (attempt === 11) {
            console.warn(`[e2e] cleanup data dir failed (${error?.code}): ${dataDir}`);
            break;
          }
          await sleep(100 + attempt * 100);
        }
      }
    }
    if (consoleErrors.length > 0) {
      console.log(`[e2e] renderer errors (${consoleErrors.length}):`);
      for (const line of consoleErrors.slice(0, 10)) console.log(`  - ${line}`);
    }
  }
}

main().catch((error) => {
  console.error(`[e2e] FAIL: ${error?.stack ?? error}`);
  stopDevServer();
  process.exitCode = 1;
});

#!/usr/bin/env node
/**
 * 崩溃恢复 UI 级 E2E（mock OpenAI + 真实 Electron + 真实 sidecar + 真实 DOM）：
 *   node apps/electron/scripts/e2e-crash-recovery.mjs
 *   或 bun run --filter kova-electron-main e2e:crash-recovery
 *
 * 覆盖（CRASH_RECOVERY_MODE）：
 *  auto（默认） 模型流式中途 kill -9 sidecar → 自动 run_resume → 最终回答；
 *               用户 Stop → 重开不自动恢复
 *  manual       崩溃后只出「继续」按钮，点了才恢复
 *  off          崩溃后不写账本、不提示、不自动请求
 *  appquit      正常退出应用 → 重启 → 只提示「应用退出时中断」→ 手动继续
 *  tool         工具执行中 kill -9 → 重启 → 手动继续，工具不自动重跑
 *
 * 前置：playwright-core、electron、bun；渲染层复用已在跑的 dev server
 * （默认 http://localhost:3108，可用 KOVA_DEV_URL 覆盖），没有则用 KOVA_E2E_PORT 起一个。
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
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
/** auto：崩溃后自动恢复 + Stop 不恢复；manual：只出「继续」按钮，点了才跑；
 *  off：不写账本、不出提示、绝不自动恢复；
 *  appquit：正常退出应用 → 重启 → 手动继续；
 *  tool：工具执行中崩溃 → 重启 → 手动继续（工具不自动重跑）。 */
const requestedMode = process.env.CRASH_RECOVERY_MODE ?? "auto";
const allowedModes = ["auto", "manual", "off", "appquit", "tool"];
if (!allowedModes.includes(requestedMode)) {
  console.error(`unknown CRASH_RECOVERY_MODE="${requestedMode}" (expected ${allowedModes.join("|")})`);
  process.exit(2);
}
const crashRecoveryMode = requestedMode;
const seedRecoveryMode =
  crashRecoveryMode === "appquit" || crashRecoveryMode === "tool"
    ? "auto"
    : crashRecoveryMode;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const RETRYABLE_RM_CODES = new Set(["ENOTEMPTY", "EBUSY", "EPERM", "ENOENT"]);
/**
 * 临时目录清理竞态：Electron 关闭后 sidecar / SQLite 句柄可能还会晚几百 ms
 * 写入 dataDir，直接 rmSync 会 ENOTEMPTY。退避重试；最终仍失败只告警，
 * 不能让清理把真正的用例失败掩盖成一条 ENOTEMPTY。
 */
async function removePathWithRetry(path, label) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = error?.code;
      if (attempt === 11 || !RETRYABLE_RM_CODES.has(code)) {
        console.warn(`[e2e] cleanup ${label} failed (${code}): ${path}`);
        return;
      }
      await sleep(100 + attempt * 100);
    }
  }
}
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

async function reachable(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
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
  nextProc = spawn(join(repo, "apps/desktop/node_modules/.bin/next"), ["dev", "-p", String(devPort)], {
    cwd: join(repo, "apps/desktop"),
    stdio: "inherit",
    detached: process.platform !== "win32",
  });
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

/** 重载后先等主输入框挂载：慢 CI 上首屏/会话快照可能晚于固定 sleep。 */
async function waitForComposerReady(page) {
  const composer = page.locator('[data-slot="aui-cm-input"] .cm-content').last();
  await composer.waitFor({ state: "visible", timeout: 30_000 }).catch(() => {});
}

/**
 * reload 只等 commit：CI 上 Next dev/HMR 偶发 domcontentloaded 迟迟不触发
 * （review-summary 步骤曾卡满 90s 超时）；提交后由 waitForComposerReady
 * 与场景内文案等待兜底，90s 超时留给慢 CI 的实际导航/编译。
 */
async function reloadPage(page) {
  await page.reload({ waitUntil: "commit", timeout: 90_000 });
}

/**
 * 等恢复提示。CI 失败现场没有截图，超时前把正文与最近 run_state 打进日志，
 * 区分「提示没渲染」和「快照还没到/被 auto resume 抢先」。
 */
async function waitForRecoveryNote(page, label, dataDir, timeoutMs = 45_000) {
  try {
    await waitFor(() => containsText(page, label), label, timeoutMs);
  } catch (error) {
    const body = await bodyText(page).catch(() => "");
    console.log(`[e2e] ${label} missing; body=${body.slice(0, 2_000)}`);
    try {
      console.log(
        `[e2e] run states (tail)=${JSON.stringify(readRunStates(dataDir).slice(-8), null, 2)}`,
      );
    } catch (diagError) {
      console.log(`[e2e] run states unavailable: ${diagError}`);
    }
    throw error;
  }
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

/** tool 场景的副作用探针：bash 写入一行；恢复后仍只有一行才证明没有重跑。 */
const toolMarkerFile = join(tmpdir(), `kova-e2e-tool-${randomUUID()}`);

/**
 * 慢速 mock：第一条 A 请求只发 partial 保持连接；第二条 A 请求立即回
 * "RECOVERED"；B 请求只发 partial 保持连接（供 Stop 用例）。
 */
function startSlowMock(log = () => {}) {
  const state = {
    aRequests: 0,
    manualRequests: 0,
    offRequests: 0,
    offAliveRequests: 0,
    stopRequests: 0,
    appquitRequests: 0,
    toolRequests: 0,
    total: 0,
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "mock-model", object: "model", owned_by: "e2e", context_window: 128_000, max_tokens: 8_192 }],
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
    const id = `chatcmpl-e2e-${state.total}`;
    sendSse(res, chunk(id, created, { role: "assistant", content: null }));

    // 标题请求：快速纯文本，避免拖慢 UI
    if (systemText.includes("生成简短会话标题") || userText.startsWith("User Prompt:")) {
      sendSse(res, chunk(id, created, { content: "E2E 崩溃恢复" }));
      sendSse(res, chunk(id, created, {}, "stop"));
      res.end("data: [DONE]\n\n");
      return;
    }

    if (userText.includes("E2E_CRASH_RECOVERY_APPQUIT")) {
      state.appquitRequests += 1;
      if (state.appquitRequests === 1) {
        log(`[mock] APPQUIT request #1 -> hold`);
        sendSse(res, chunk(id, created, { content: "PARTIAL-APPQUIT" }));
        return;
      }
      log(`[mock] APPQUIT request #${state.appquitRequests} -> RECOVERED`);
      sendSse(res, chunk(id, created, { content: "RECOVERED" }));
      sendSse(res, chunk(id, created, {}, "stop"));
      res.end("data: [DONE]\n\n");
      return;
    }

    if (userText.includes("E2E_CRASH_RECOVERY_TOOL")) {
      state.toolRequests += 1;
      if (state.toolRequests === 1) {
        log(`[mock] TOOL request #1 -> bash tool call`);
        sendSse(
          res,
          chunk(id, created, {
            tool_calls: [
              {
                index: 0,
                id: "call_e2e_tool_1",
                type: "function",
                function: {
                  name: "bash",
                  arguments: JSON.stringify({
                    command: `echo run >> '${toolMarkerFile.replace(/'/g, "'\\''")}'; sleep 20`,
                    timeout: 60,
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
      log(`[mock] TOOL request #${state.toolRequests} -> RECOVERED`);
      sendSse(res, chunk(id, created, { content: "RECOVERED" }));
      sendSse(res, chunk(id, created, {}, "stop"));
      res.end("data: [DONE]\n\n");
      return;
    }

    if (userText.includes("E2E_CRASH_RECOVERY_OFF_ALIVE")) {
      state.offAliveRequests += 1;
      log(`[mock] OFF-ALIVE request #${state.offAliveRequests} -> ALIVE`);
      sendSse(res, chunk(id, created, { content: "ALIVE" }));
      sendSse(res, chunk(id, created, {}, "stop"));
      res.end("data: [DONE]\n\n");
      return;
    }

    if (userText.includes("E2E_CRASH_RECOVERY_OFF")) {
      state.offRequests += 1;
      log(`[mock] OFF request #${state.offRequests} -> hold`);
      sendSse(res, chunk(id, created, { content: "PARTIAL-OFF" }));
      return;
    }

    if (userText.includes("E2E_CRASH_RECOVERY_MANUAL")) {
      state.manualRequests += 1;
      if (state.manualRequests === 1) {
        log(`[mock] MANUAL request #1 -> hold`);
        sendSse(res, chunk(id, created, { content: "PARTIAL-MANUAL" }));
        return;
      }
      log(`[mock] MANUAL request #${state.manualRequests} -> RECOVERED`);
      sendSse(res, chunk(id, created, { content: "RECOVERED" }));
      sendSse(res, chunk(id, created, {}, "stop"));
      res.end("data: [DONE]\n\n");
      return;
    }

    if (userText.includes("E2E_CRASH_RECOVERY_A")) {
      state.aRequests += 1;
      if (state.aRequests === 1) {
        log(`[mock] A request #1 -> hold`);
        sendSse(res, chunk(id, created, { content: "PARTIAL-BEFORE-CRASH" }));
        // 保持连接：等 sidecar 被 kill，socket 关闭
        return;
      }
      log(`[mock] A request #${state.aRequests} -> RECOVERED`);
      sendSse(res, chunk(id, created, { content: "RECOVERED" }));
      sendSse(res, chunk(id, created, {}, "stop"));
      res.end("data: [DONE]\n\n");
      return;
    }

    if (userText.includes("E2E_CRASH_RECOVERY_STOP")) {
      state.stopRequests += 1;
      log(`[mock] STOP request #${state.stopRequests} -> hold`);
      sendSse(res, chunk(id, created, { content: "STOPPING" }));
      // 保持连接：用户点 Stop 后 sidecar 断开
      return;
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

function sidecarPid(marker) {
  const out = execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" });
  for (const line of out.split("\n")) {
    if (line.includes(marker) && !line.includes("ps -ax")) {
      const pid = Number(line.trim().split(/\s+/)[0]);
      if (Number.isFinite(pid) && pid > 0) return pid;
    }
  }
  return undefined;
}

async function waitSidecarPid(marker, timeoutMs = 30_000) {
  let pid;
  await waitFor(
    () => {
      pid = sidecarPid(marker);
      return pid !== undefined;
    },
    "sidecar process",
    timeoutMs,
    200,
  );
  return pid;
}

function sessionFiles(dataDir) {
  try {
    return readdirSync(join(dataDir, "sessions"))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(dataDir, "sessions", name));
  } catch {
    return [];
  }
}

function readRunStates(dataDir) {
  const rows = [];
  for (const file of sessionFiles(dataDir)) {
    let raw = "";
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row?.type === "run_state") rows.push(row);
      } catch {
        /* torn tail */
      }
    }
  }
  return rows;
}

async function removeOverlays(page) {
  await page.evaluate(() => {
    for (const el of Array.from(document.querySelectorAll("div.fixed.inset-0"))) {
      const z = getComputedStyle(el).zIndex;
      if (z && Number(z) >= 50) el.remove();
    }
  });
}

/** 启动 Electron + 等首屏 + 跳过引导，返回 app/page；appquit 场景会复用同一 dataDir 再调一次。 */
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
  // 首屏 / composer 失败时也要能关掉已启动的 Electron，否则残留进程会继续写 dataDir
  onLaunch?.(app);
  const page = await app.firstWindow({ timeout: 60_000 });
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300));
  });
  page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`));
  await page.waitForLoadState("domcontentloaded");
  await sleep(1500);
  // 界面语言固定中文：直接写 localStorage 再 reload 会被旧页 beforeunload 的
  // 内存 prefs 落盘覆盖回 "system"（英文 CI 上变英文 UI，中文 selector 全
  // 匹配不到）；addInitScript 在每次新文档执行脚本前写入，reload 后也生效。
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
  // CI 上 Next dev 首编 + sidecar 启动比本地慢；固定 sleep 会在慢机上误判
  await sleep(500);
  // 只认主输入框的 CodeMirror，避免把其他 .cm-content 当成 composer
  const composer = page.locator('[data-slot="aui-cm-input"] .cm-content').last();
  try {
    await composer.waitFor({ state: "visible", timeout: 30_000 });
  } catch {
    /* 下面统一报错并带正文摘要 */
  }
  // 等 composer 出来后再清浮层：慢 CI 上 overlay 可能晚于 500ms 挂载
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
  // 语言播种必须真的生效：UI 是英文时中文按钮/恢复提示断言会全部失效。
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

  const mock = await startSlowMock((line) => console.log(line));
  console.log(`[e2e] slow mock: ${mock.baseUrl}`);
  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-crash-recovery-"));
  const marker = `--e2e-crash-recovery=${randomUUID()}`;
  execFileSync(
    bunBin,
    [
      join(scriptDir, "e2e-session-control-seed.ts"),
      dataDir,
      mock.baseUrl,
      seedRecoveryMode,
    ],
    { stdio: "inherit" },
  );

  let app;
  let page;
  // launchUi 在 composer 等待失败时会抛错，外层 app 拿不到；holder 让 finally 仍能关掉进程
  const launched = { app: undefined };
  const consoleErrors = [];
  try {
    ({ app, page } = await launchUi(dataDir, marker, consoleErrors, (value) => {
      launched.app = value;
    }));

    // ---------- A: 流式中途 kill -9，自动恢复 ----------
    if (crashRecoveryMode === "auto") {
    await page.evaluate(() => {
      window.__e2e = { piExit: 0 };
      window.kovaHost.eventsOn((m) => {
        if (m.event === "pi-exit") window.__e2e.piExit += 1;
      });
    });
    await page.evaluate(() => document.querySelector('[data-slot="aui-cm-input"] .cm-content')?.focus?.());
    await page.keyboard.type("E2E_CRASH_RECOVERY_A 请回答恢复测试", { delay: 10 });
    await page.keyboard.press("Enter");

    await waitFor(() => mock.state.aRequests >= 1, "first A request", 60_000, 200);
    const pid = await waitSidecarPid(marker);
    console.log(`[e2e] killing sidecar pid=${pid}`);
    process.kill(pid, "SIGKILL");
    await waitFor(async () => (await page.evaluate(() => window.__e2e.piExit)) > 0, "pi-exit", 20_000);
    // 换代后桌面会重拉快照；快照带 pendingRun=auto → 自动 run_resume。
    await waitFor(() => mock.state.aRequests >= 2, "auto resume request", 45_000, 300);
    await waitFor(() => containsText(page, "RECOVERED"), "recovered answer", 45_000, 300);
    console.log("[e2e] auto resume visible");

    const states = readRunStates(dataDir);
    assert(
      states.some((r) => r.phase === "done" && (r.resumeOf || r.restarts > 0)),
      "transcript missing resumed run_state",
    );

    // ---------- B: 用户 Stop，重开不自动恢复 ----------
    // 新对话：点侧栏「新对话」按钮（避免复用 A 会话）
    const newChat = page.getByRole("button", { name: /新对话|New chat/ }).first();
    // 不再静默跳过（找不到就等 60s STOP 超时，掩盖真实原因）
    await newChat.waitFor({ state: "visible", timeout: 20_000 });
    await newChat.click();
    // 等真的切到新草稿（A 会话正文退场）再输入：慢 CI 上固定 sleep 不够时，
    // STOP 消息会送进 A 会话。
    await waitFor(
      async () => !(await containsText(page, "E2E_CRASH_RECOVERY_A")),
      "new chat draft",
      20_000,
      200,
    );
    await waitForComposerReady(page);
    await page.evaluate(() => document.querySelector('[data-slot="aui-cm-input"] .cm-content')?.focus?.());
    await page.keyboard.type("E2E_CRASH_RECOVERY_STOP 请回答停止测试", { delay: 10 });
    await page.keyboard.press("Enter");
    await waitFor(() => mock.state.stopRequests >= 1, "STOP request", 60_000, 200);
    const cancel = page.locator(".aui-composer-cancel").first();
    await cancel.waitFor({ timeout: 15_000 });
    await cancel.click();
    await sleep(1500);
    // 等一轮结算（stop 后会出现已停止分隔线或回到空闲）
    await waitFor(async () => (await page.locator(".aui-composer-cancel").count()) === 0, "stop settled", 20_000);
    const stopRequestsAfterStop = mock.state.stopRequests;
    assert(
      readRunStates(dataDir).some(
        (r) => r.phase === "interrupted" && r.reason === "user_stop",
      ),
      "missing user_stop run_state",
    );

    // 重开 A 会话并不应触发任何新的 mock 请求；这里直接刷新页面，让快照重新物化。
    await reloadPage(page);
    await waitForComposerReady(page);
    await sleep(2500);
    await page.evaluate(() => {
      for (const el of Array.from(document.querySelectorAll("div.fixed.inset-0"))) {
        const z = getComputedStyle(el).zIndex;
        if (z && Number(z) >= 50) el.remove();
      }
    });
    await sleep(4000);
    assert(
      mock.state.stopRequests === stopRequestsAfterStop,
      `Stop run was auto-resumed: ${stopRequestsAfterStop} -> ${mock.state.stopRequests}`,
    );
    assert(mock.state.aRequests === 2, `A run restarted unexpectedly: ${mock.state.aRequests}`);
    assert(
      (await page.locator('[data-slot="aui_run-recovery-note"]').count()) === 0,
      "user_stop rendered a recovery note",
    );
    } else if (crashRecoveryMode === "manual") {
      // ---------- MANUAL: 只提示，点了才恢复 ----------
      await page.evaluate(() => {
        window.__e2e = { piExit: 0 };
        window.kovaHost.eventsOn((m) => {
          if (m.event === "pi-exit") window.__e2e.piExit += 1;
        });
      });
      await page.evaluate(() => document.querySelector('[data-slot="aui-cm-input"] .cm-content')?.focus?.());
      await page.keyboard.type("E2E_CRASH_RECOVERY_MANUAL 请回答手动恢复测试", { delay: 10 });
      await page.keyboard.press("Enter");
      await waitFor(() => mock.state.manualRequests >= 1, "manual first request", 60_000, 200);
      const pid = await waitSidecarPid(marker);
      console.log(`[e2e] killing sidecar pid=${pid}`);
      process.kill(pid, "SIGKILL");
      await waitFor(async () => (await page.evaluate(() => window.__e2e.piExit)) > 0, "pi-exit", 20_000);
      await reloadPage(page);
    await waitForComposerReady(page);
      await sleep(2500);
      await page.evaluate(() => {
        for (const el of Array.from(document.querySelectorAll("div.fixed.inset-0"))) {
          const z = getComputedStyle(el).zIndex;
          if (z && Number(z) >= 50) el.remove();
        }
      });
      // manual 模式不应自动发请求：等一会儿仍然是 1
      await sleep(4000);
      assert(
        mock.state.manualRequests === 1,
        `manual mode auto-resumed: ${mock.state.manualRequests}`,
      );
      await waitForRecoveryNote(page, "上次执行被中断", dataDir);
      const continueBtn = page
        .locator('[data-slot="aui_run-recovery-note"] button')
        .first();
      await continueBtn.waitFor({ timeout: 10_000 });
      await continueBtn.click();
      await waitFor(() => mock.state.manualRequests >= 2, "manual resume request", 45_000, 300);
      await waitFor(() => containsText(page, "RECOVERED"), "manual recovered answer", 45_000, 300);
      console.log("[e2e] manual resume visible");
    } else if (crashRecoveryMode === "off") {
      // ---------- OFF: 不写账本、不提示、不自动；并证明重载后 sidecar 仍可用 ----------
      await page.evaluate(() => {
        window.__e2e = { piExit: 0 };
        window.kovaHost.eventsOn((m) => {
          if (m.event === "pi-exit") window.__e2e.piExit += 1;
        });
      });
      await page.evaluate(() => document.querySelector('[data-slot="aui-cm-input"] .cm-content')?.focus?.());
      await page.keyboard.type("E2E_CRASH_RECOVERY_OFF 请回答关闭测试", { delay: 10 });
      await page.keyboard.press("Enter");
      await waitFor(() => mock.state.offRequests >= 1, "off first request", 60_000, 200);
      const pid = await waitSidecarPid(marker);
      console.log(`[e2e] killing sidecar pid=${pid}`);
      process.kill(pid, "SIGKILL");
      await waitFor(async () => (await page.evaluate(() => window.__e2e.piExit)) > 0, "pi-exit", 20_000);
      await reloadPage(page);
    await waitForComposerReady(page);
      await sleep(2500);
      await removeOverlays(page);
      // 会话必须真的重新加载出来，否则「无提示/无账本」可能是空页面假通过
      await waitFor(
        () => containsText(page, "E2E_CRASH_RECOVERY_OFF 请回答关闭测试"),
        "off session content",
        20_000,
      );
      await sleep(3000);
      assert(
        mock.state.offRequests === 1,
        `off mode auto-resumed: ${mock.state.offRequests}`,
      );
      assert(
        (await page.locator('[data-slot="aui_run-recovery-note"]').count()) === 0,
        "off mode rendered a recovery note",
      );
      // 再发一条真实 prompt，证明重载后的 sidecar 活着（off 不写相位账本）
      await page.evaluate(() => document.querySelector('[data-slot="aui-cm-input"] .cm-content')?.focus?.());
      await page.keyboard.type("E2E_CRASH_RECOVERY_OFF_ALIVE 请回答存活测试", { delay: 10 });
      await page.keyboard.press("Enter");
      await waitFor(() => mock.state.offAliveRequests >= 1, "off alive request", 45_000, 300);
      await waitFor(() => containsText(page, "ALIVE"), "off alive answer", 45_000, 300);
      const nonTerminal = readRunStates(dataDir).filter(
        (r) => r.phase !== "done" && r.phase !== "failed" && r.phase !== "interrupted",
      );
      assert(
        nonTerminal.length === 0,
        `off mode wrote non-terminal run_state rows: ${nonTerminal.length}`,
      );
      console.log("[e2e] off mode has no ledger / no recovery; sidecar alive");
    } else if (crashRecoveryMode === "appquit") {
      // ---------- APPQUIT: 正常退出应用 → 重启 → 只提示，手动继续 ----------
      await page.evaluate(() => document.querySelector('[data-slot="aui-cm-input"] .cm-content')?.focus?.());
      await page.keyboard.type("E2E_CRASH_RECOVERY_APPQUIT 请回答退出恢复测试", { delay: 10 });
      await page.keyboard.press("Enter");
      await waitFor(() => mock.state.appquitRequests >= 1, "appquit first request", 60_000, 200);
      // 关窗前等 pi-last-thread 指针落盘：重启靠它回切到被中断的会话。
      // 慢 CI 上侧栏列表同步晚于 mock 请求，立即关窗会让重开停在空白新草稿，
      // 恢复提示自然看不到。
      await waitFor(
        () => page.evaluate(() => Boolean(localStorage.getItem("pi-last-thread"))),
        "last-thread pointer",
        20_000,
        200,
      );
      console.log("[e2e] closing app gracefully");
      await app.close();
      app = undefined;
      const relaunchMarker = `--e2e-crash-recovery=${randomUUID()}`;
      ({ app, page } = await launchUi(dataDir, relaunchMarker, consoleErrors, (value) => {
        launched.app = value;
      }));
      await sleep(4000);
      assert(
        mock.state.appquitRequests === 1,
        `app_quit auto-resumed: ${mock.state.appquitRequests}`,
      );
      await waitForRecoveryNote(page, "上次在应用退出时中断", dataDir);
      const continueBtn = page
        .locator('[data-slot="aui_run-recovery-note"] button')
        .first();
      await continueBtn.waitFor({ timeout: 10_000 });
      await continueBtn.click();
      await waitFor(() => mock.state.appquitRequests >= 2, "appquit resume request", 45_000, 300);
      await waitFor(() => containsText(page, "RECOVERED"), "appquit recovered answer", 45_000, 300);
      assert(
        readRunStates(dataDir).some(
          (r) => r.phase === "interrupted" && r.reason === "app_quit",
        ),
        "missing app_quit run_state",
      );
      console.log("[e2e] app_quit manual resume visible");
    } else {
      // ---------- TOOL: 工具执行中崩溃 → 手动继续，工具不自动重跑 ----------
      await page.evaluate(() => {
        window.__e2e = { piExit: 0 };
        window.kovaHost.eventsOn((m) => {
          if (m.event === "pi-exit") window.__e2e.piExit += 1;
        });
      });
      await page.evaluate(() => document.querySelector('[data-slot="aui-cm-input"] .cm-content')?.focus?.());
      await page.keyboard.type("E2E_CRASH_RECOVERY_TOOL 请回答工具恢复测试", { delay: 10 });
      await page.keyboard.press("Enter");

      // ask 档下 bash 必须先过审批卡。运行账本的 tool_exec 在 beforeToolCall **之前**
      // 就写了（pi-agent-core 先 emit tool_execution_start，再 prepareToolCall →
      // beforeToolCall），所以「账本已是 tool_exec」不等于「审批已过」：慢机上卡片
      // 晚挂载，单次 count 会漏点，命令一直挂在审批态，15s 探针超时（本地把渲染层
      // CPU 限速 8x 可稳定复现，CI 慢机同形）。这里先等卡片出现再点；若本轮不需要
      // 审批（策略已放行），副作用会先落地，同样放行。
      const approval = page.getByRole("button", { name: /批准|仅这一次|Approve|Just this once/i }).first();
      const toolMarkerWritten = () => {
        try {
          return readFileSync(toolMarkerFile, "utf8").includes("run");
        } catch {
          return false;
        }
      };
      await waitFor(
        async () => toolMarkerWritten() || (await approval.count()) > 0,
        "tool approval card or side-effect",
        30_000,
        200,
      );
      if ((await approval.count()) > 0) await approval.click();
      await waitFor(
        () => readRunStates(dataDir).some((r) => r.phase === "tool_exec"),
        "tool_exec ledger",
        30_000,
        300,
      );
      // 先证明 bash 真的执行过一次（写入探针文件），再杀 sidecar
      await waitFor(
        toolMarkerWritten,
        "tool side-effect marker",
        30_000,
        200,
      );
      const pid = await waitSidecarPid(marker);
      console.log(`[e2e] killing sidecar pid=${pid} during tool_exec`);
      process.kill(pid, "SIGKILL");
      await waitFor(async () => (await page.evaluate(() => window.__e2e.piExit)) > 0, "pi-exit", 20_000);
      await reloadPage(page);
    await waitForComposerReady(page);
      await sleep(2500);
      await removeOverlays(page);
      await sleep(3000);
      assert(
        mock.state.toolRequests === 1,
        `tool run auto-resumed: ${mock.state.toolRequests}`,
      );
      await waitForRecoveryNote(page, "上次执行被中断", dataDir);
      const continueBtn = page
        .locator('[data-slot="aui_run-recovery-note"] button')
        .first();
      await continueBtn.waitFor({ timeout: 10_000 });
      await continueBtn.click();
      await waitFor(() => mock.state.toolRequests >= 2, "tool resume request", 45_000, 300);
      await waitFor(() => containsText(page, "RECOVERED"), "tool recovered answer", 45_000, 300);
      assert(
        readRunStates(dataDir).some((r) => r.phase === "tool_exec"),
        "missing tool_exec run_state",
      );
      // 核心不变式：恢复只重试模型请求，不重跑已经执行过的 bash
      const toolRuns = readFileSync(toolMarkerFile, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0);
      assert(
        toolRuns.length === 1,
        `tool was re-executed on resume: ${toolRuns.length} run(s)`,
      );
      console.log("[e2e] tool_exec manual resume visible (tool executed once)");
    }

    console.log("[e2e] ALL PASS");
    if (consoleErrors.length > 0) {
      console.log(`[e2e] renderer errors (${consoleErrors.length}):`);
      for (const line of consoleErrors.slice(0, 10)) console.log(`  - ${line}`);
    }
  } finally {
    // 无论 KEEP 与否都收掉 Electron / dev server / mock；KEEP 只保留现场数据。
    // 清理失败只告警：不能让 finally 的 ENOTEMPTY 覆盖掉真正的用例失败。
    try {
      await (app ?? launched.app)?.close();
    } catch (error) {
      console.warn(`[e2e] cleanup app close failed: ${error}`);
    }
    // sidecar 是 Electron 的子进程，可能比 app.close() 晚落盘/退出
    await sleep(300);
    try {
      stopDevServer();
    } catch (error) {
      console.warn(`[e2e] cleanup dev server failed: ${error}`);
    }
    try {
      await mock.close();
    } catch (error) {
      console.warn(`[e2e] cleanup mock server failed: ${error}`);
    }
    if (!keep) {
      await removePathWithRetry(dataDir, "data dir");
      try {
        rmSync(toolMarkerFile, { force: true });
      } catch (error) {
        console.warn(`[e2e] cleanup marker failed: ${error}`);
      }
    }
  }
}

main().catch((error) => {
  console.error(`FAIL: ${error?.stack ?? error}`);
  process.exit(1);
});

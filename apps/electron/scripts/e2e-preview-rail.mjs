#!/usr/bin/env node
/**
 * 轮次刻度条长会话压测 E2E（mock OpenAI + 真实 Electron + 真实 sidecar + DOM）：
 *   node apps/electron/scripts/e2e-preview-rail.mjs
 *   或 bun run --filter kova-electron-main e2e:preview-rail
 *
 * 场景（对应用户反馈）：3 个会话各 200 条消息，同时流式输出；在其中一个会话里
 * 用滚轮来回滚动，检查左侧轮次刻度条是否还卡。
 *
 * 断言：
 *  1. 200 轮会话的刻度条渲染出 ~200 个刻度项
 *  2. 滚动过程中激活刻度持续切换（aria-current="location" 变化 ≥ 3 次）
 *  3. 滚动窗口内没有超过阈值的 long task（默认 600ms，可用
 *     KOVA_E2E_LONG_TASK_MAX_MS 覆盖；修复前长会话停稳会出现 1~3s 长任务）
 *  4. 另外两个会话在后台仍在流式输出（切过去能看到 "chunk" 文本）
 *
 * 前置：playwright-core、electron、bun；渲染层复用已在跑的 next dev，
 * 没有则自动拉起（结束只杀自己拉起的那个）。
 *
 * 前置提醒：沙箱实例要同时设 KOVA_CREDENTIALS_FILE
 * （如 $KOVA_DATA_DIR/shared-credentials.json）——桌面实例启动即整文件重建
 * 用户级 ~/.kova/credentials.json，不隔离会把真实共享凭据镜像覆盖成测试数据。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockOpenAI } from "./mock-openai-server.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
// 专用端口：绝不复用 3000——那可能是另一个工作区（原仓库）的 next dev。
// Next 16 对同一项目目录有 dev 锁：本 worktree 已有 dev server 时新进程会退出并
// 打印现有地址，ensureDevServer 会识别并复用那一个（只在确认同目录时）。
const devPort = Number(process.env.KOVA_E2E_PORT ?? 3107);
let devUrl = process.env.KOVA_DEV_URL ?? `http://localhost:${devPort}`;
const keep = process.env.KEEP === "1";
const ROUNDS = 200;
const LONG_TASK_MAX_MS = Number(process.env.KOVA_E2E_LONG_TASK_MAX_MS ?? 600);
const WINDOW_SIZE = { width: 1600, height: 1000 };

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(message) {
  throw new Error(message);
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const reachable = async (url = devUrl) => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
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
  nextProc = spawn(join(repo, "apps/desktop/node_modules/.bin/next"), ["dev", "-p", String(devPort)], {
    cwd: join(repo, "apps/desktop"),
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  // Next 的同目录 dev 锁：新进程会退出并打印「已有 server」的地址，识别后复用
  const lockedCandidates = new Set();
  const scan = (buf) => {
    for (const match of String(buf).matchAll(/http:\/\/localhost:(\d+)/g)) {
      lockedCandidates.add(`http://localhost:${match[1]}`);
    }
    process.stderr.write(buf);
  };
  nextProc.stdout?.on("data", scan);
  nextProc.stderr?.on("data", scan);
  for (let i = 0; i < 150; i += 1) {
    if (await reachable()) {
      console.log("[e2e] next dev ready");
      return;
    }
    for (const candidate of lockedCandidates) {
      if (candidate === devUrl) continue;
      if (await reachable(candidate)) {
        devUrl = candidate;
        console.log(`[e2e] reuse existing same-dir dev server: ${devUrl}`);
        nextProc = null; // 不杀别人拉起的实例（我们的子进程已因锁退出）
        return;
      }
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
    /* 已退出 */
  }
  nextProc = null;
}

function ensureElectronMain() {
  const out = join(electronDir, "dist", "main.cjs");
  if (existsSync(out)) return;
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

async function waitFor(fn, label, timeoutMs = 60_000, intervalMs = 300) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const rowByTitle = (page, title) =>
  page.locator('[data-slot="aui_thread-list-item"]', { hasText: title }).first();

const railItemCount = (page) =>
  page.locator('[data-slot="preview-rail-item"]').count();

const activeRailId = (page) =>
  page.evaluate(() => {
    const el = document.querySelector('[data-slot="preview-rail-item"][aria-current="location"]');
    return el?.getAttribute("data-item-id") ?? null;
  });

async function openSession(page, title) {
  // 会话被自动归到「项目」分组（组默认折叠），先把折叠的组展开再点会话行
  const groups = page.locator("[data-project-drop-id]");
  const groupCount = await groups.count();
  for (let i = 0; i < groupCount; i += 1) {
    const group = groups.nth(i);
    if ((await group.getAttribute("aria-expanded")) !== "true") {
      await group.click().catch(() => {});
      await sleep(250);
    }
  }
  const row = rowByTitle(page, title);
  try {
    await row.waitFor({ state: "visible", timeout: 30_000 });
  } catch (error) {
    const dump = await page.evaluate(() => ({
      text: document.body.innerText.slice(0, 800),
      items: document.querySelectorAll('[data-slot="aui_thread-list-item"]').length,
      slots: Array.from(document.querySelectorAll('[data-slot^="aui_thread"]'))
        .map((el) => el.getAttribute("data-slot"))
        .slice(0, 12),
    }));
    console.error("[e2e] sidebar dump:", JSON.stringify(dump));
    await page.screenshot({ path: "/tmp/kova-preview-rail-sidebar.png" });
    throw error;
  }
  await row.click();
  await page
    .locator('[data-slot="aui_thread-viewport"]')
    .first()
    .waitFor({ state: "visible", timeout: 30_000 });
  await sleep(800);
}

async function sendPrompt(page, text) {
  const composer = page.locator(".cm-content").last();
  await composer.waitFor({ state: "visible", timeout: 20_000 });
  await composer.click();
  await sleep(150);
  await page.keyboard.type(text, { delay: 8 });
  await sleep(250);
  await page.keyboard.press("Enter");
  await sleep(700);
}

async function main() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) fail("bun not found as an absolute path (set BUN_BIN)");
  ensureElectronMain();
  await ensureDevServer();

  const mock = await startMockOpenAI({ log: (line) => console.log(line) });
  console.log(`[e2e] mock OpenAI: ${mock.baseUrl}`);

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-preview-rail-"));
  const shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  execFileSync(bunBin, [join(scriptDir, "e2e-preview-rail-seed.ts"), dataDir, mock.baseUrl], {
    stdio: "inherit",
  });

  let app;
  const consoleErrors = [];
  try {
    app = await _electron.launch({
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
      if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300));
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`));
    await page.waitForLoadState("domcontentloaded");
    await sleep(1500);

    // 刻度条要求消息列宽 ≥ 900；E2E 窗口给足宽度
    await app.evaluate(({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows()[0];
      win?.setSize(size.width, size.height);
    }, WINDOW_SIZE);

    // 隔离库 localStorage 是空的：跳过首次引导，固定中文
    await page.evaluate((version) => {
      try {
        localStorage.setItem("onboarding.completed.v1", "1");
        localStorage.setItem("changelog.seenVersion.v1", version);
        const raw = localStorage.getItem("ui.prefs");
        const prefs = raw ? JSON.parse(raw) : {};
        localStorage.setItem("ui.prefs", JSON.stringify({ ...prefs, locale: "zh" }));
      } catch {
        /* 隐私模式 */
      }
    }, appVersion);
    await page.reload({ waitUntil: "domcontentloaded" });
    await sleep(2500);

    // 关掉可能的首启引导覆盖层（与 e2e-chat 同款）
    await page.evaluate(() => {
      const overlays = Array.from(document.querySelectorAll("div.fixed.inset-0"));
      for (const el of overlays) {
        const z = getComputedStyle(el).zIndex;
        if (z && Number(z) >= 50) el.remove();
      }
    });
    await sleep(300);

    // 1) 打开第一个 200 轮会话，确认刻度条渲染出来
    await openSession(page, "E2E 长会话 1");
    await waitFor(
      async () => (await railItemCount(page)) >= ROUNDS - 5,
      `rail items >= ${ROUNDS - 5}`,
      30_000,
    );
    const railCount = await railItemCount(page);
    assert(
      railCount >= ROUNDS - 5,
      `刻度条只有 ${railCount} 项（期望 ~${ROUNDS}）；窗口太窄时 showRail 会隐藏`,
    );

    // 2) 三个会话依次发起慢速流式（mock 的 E2E_SLOW_RUN 每 400ms 一块、约 60s）
    await sendPrompt(page, "E2E_SLOW_RUN 长会话 1 持续输出");
    await openSession(page, "E2E 长会话 2");
    await sendPrompt(page, "E2E_SLOW_RUN 长会话 2 持续输出");
    await openSession(page, "E2E 长会话 3");
    await sendPrompt(page, "E2E_SLOW_RUN 长会话 3 持续输出");

    // 3) 回到第一个会话：此时三路流式并发
    await openSession(page, "E2E 长会话 1");
    await waitFor(
      async () => (await page.evaluate(() => document.body.innerText)).includes("chunk"),
      "first session streaming chunks",
      30_000,
    );

    // 4) 安装 long task 探针，滚轮来回滚 3~4 秒
    await page.evaluate(() => {
      const state = { startedAt: performance.now(), durations: [] };
      window.__railPerf = state;
      try {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.startTime >= state.startedAt) state.durations.push(entry.duration);
          }
        });
        observer.observe({ entryTypes: ["longtask"] });
        window.__railPerfObserver = observer;
      } catch {
        /* 环境不支持 longtask：只报 0 */
      }
    });

    const scrollPoint = await page.evaluate(() => {
      const el = document.querySelector('[data-slot="aui_thread-viewport"]');
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    });
    assert(scrollPoint, "thread viewport not found");
    await page.mouse.move(scrollPoint.x, scrollPoint.y);

    const activeSamples = new Set();
    const sampleActive = async () => {
      const id = await activeRailId(page);
      if (id) activeSamples.add(id);
    };
    for (let i = 0; i < 18; i += 1) {
      await page.mouse.wheel(0, -1400);
      await sleep(90);
      await sampleActive();
    }
    for (let i = 0; i < 18; i += 1) {
      await page.mouse.wheel(0, 1400);
      await sleep(90);
      await sampleActive();
    }

    const perf = await page.evaluate(() => {
      window.__railPerfObserver?.disconnect();
      const durations = window.__railPerf?.durations ?? [];
      return {
        longTaskCount: durations.length,
        longTaskMaxMs: durations.length ? Math.max(...durations) : 0,
        longTaskTotalMs: durations.reduce((sum, value) => sum + value, 0),
      };
    });

    // 5) 另外两个会话仍在后台流式：切过去应能看到 chunk 文本
    await openSession(page, "E2E 长会话 2");
    const session2Streamed = await waitFor(
      async () => (await page.evaluate(() => document.body.innerText)).includes("chunk"),
      "session 2 background chunks",
      20_000,
    ).then(() => true);
    await openSession(page, "E2E 长会话 3");
    const session3Streamed = await waitFor(
      async () => (await page.evaluate(() => document.body.innerText)).includes("chunk"),
      "session 3 background chunks",
      20_000,
    ).then(() => true);

    const pageErrors = consoleErrors.filter((line) => line.startsWith("pageerror:"));
    const result = {
      ok: true,
      railCount,
      activeTickSwitches: activeSamples.size,
      longTaskMaxMs: Math.round(perf.longTaskMaxMs),
      longTaskCount: perf.longTaskCount,
      longTaskTotalMs: Math.round(perf.longTaskTotalMs),
      longTaskThresholdMs: LONG_TASK_MAX_MS,
      session2Streamed,
      session3Streamed,
      pageErrors,
    };

    // 6) 断言
    const failures = [];
    if (activeSamples.size < 3) {
      failures.push(`滚动时激活刻度只切换了 ${activeSamples.size} 次（<3）`);
    }
    if (perf.longTaskMaxMs > LONG_TASK_MAX_MS) {
      failures.push(
        `滚动窗口内出现 ${Math.round(perf.longTaskMaxMs)}ms 长任务（阈值 ${LONG_TASK_MAX_MS}ms）`,
      );
    }
    if (!session2Streamed || !session3Streamed) {
      failures.push("后台会话没有并发流式输出（未看到 chunk 文本）");
    }
    if (pageErrors.length > 0) {
      failures.push(`渲染层 pageerror: ${pageErrors[0]}`);
    }
    if (failures.length > 0) {
      result.ok = false;
      result.failures = failures;
      console.error(`[e2e] FAIL: ${failures.join("; ")}`);
    }

    writeFileSync("/tmp/kova-preview-rail-e2e.json", JSON.stringify(result, null, 2));
    await page.screenshot({ path: join(shotsDir, "final.png") });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } finally {
    await app?.close().catch(() => {});
    stopDevServer();
    await new Promise((resolveClose) => mock.server.close(resolveClose));
    if (!keep) rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("[e2e] FAIL:", error?.stack || String(error));
  rmSync("/tmp/kova-preview-rail-e2e.json", { force: true });
  process.exit(1);
});

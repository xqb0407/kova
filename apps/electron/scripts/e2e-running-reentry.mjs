#!/usr/bin/env node
/**
 * 「会话运行中切回」UI 级 E2E（mock OpenAI + 真实 Electron + 真实 sidecar + DOM）：
 *   node apps/electron/scripts/e2e-running-reentry.mjs
 *
 * 复现/验证现场：侧边栏显示会话在运行，但点进去输入框应是「暂停」而不是「发送」。
 * 路径：
 *  1. 建会话 B 并跑完一轮（控制器加载过 B、随后空闲）
 *  2. ⌘N 切到新会话 A（离开 B；30s 后 B 的控制器断开事件订阅）
 *  3. 等 31s 后，用 pi_prompt 直接让 B 在后台起跑一个 ~60s 的慢轮
 *  4. 侧栏出现运行指示后点回 B
 *  5. 断言 composer 出现 .aui-composer-cancel（暂停），且流式文本可见
 *
 * 前置：playwright-core、electron、bun；渲染层复用已在跑的 next dev，
 * 没有则自动拉起（结束只杀自己拉起的那个）。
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
const devPort = Number(process.env.KOVA_E2E_PORT ?? 3107);
const devUrl = process.env.KOVA_DEV_URL ?? `http://localhost:${devPort}`;
const keep = process.env.KEEP === "1";

const PROMPT_B = "E2E_QUICK_B 你好";
const PROMPT_A = "E2E_QUICK_A 你好";
const PROMPT_SLOW = "E2E_SLOW_RUN 请持续输出";
/** 控制器离开后 30s 断开事件订阅；多等 1s 确保已断开 */
const AWAY_MS = 31_000;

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
    if (await reachable()) {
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

const bodyText = (page) => page.evaluate(() => document.body.innerText);
async function containsText(page, needle) {
  return (await bodyText(page)).includes(needle);
}

async function sendPrompt(page, text) {
  const composer = page.locator(".cm-content").last();
  await waitFor(async () => (await composer.count()) > 0, "composer", 20_000, 200);
  await composer.click();
  await sleep(150);
  await page.keyboard.type(text, { delay: 8 });
  await sleep(200);
  await page.keyboard.press("Enter");
}

const rowByTitle = (page, title) =>
  page.locator('[data-slot="aui_thread-list-item"]', { hasText: title }).first();

async function main() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) fail("bun not found as an absolute path (set BUN_BIN)");
  ensureElectronMain();
  await ensureDevServer();

  const mock = await startMockOpenAI({ log: (line) => console.log(line) });
  console.log(`[e2e] mock OpenAI: ${mock.baseUrl}`);

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-running-reentry-"));
  const shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  execFileSync(bunBin, [join(scriptDir, "e2e-session-control-seed.ts"), dataDir, mock.baseUrl], {
    stdio: "inherit",
  });

  let app;
  const consoleErrors = [];
  let shotIndex = 0;
  const shot = async (page, name) => {
    shotIndex += 1;
    await page.screenshot({ path: join(shotsDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`) });
  };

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
      if (m.type() === "error") {
        consoleErrors.push(m.text().slice(0, 300));
        console.log(`[renderer:error] ${m.text().slice(0, 300)}`);
      }
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`));
    await page.waitForLoadState("domcontentloaded");
    await sleep(1500);

    // 隔离库：跳过引导、固定中文、标记 changelog 已读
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
    await page.evaluate(() => {
      for (const el of Array.from(document.querySelectorAll("div.fixed.inset-0"))) {
        const z = getComputedStyle(el).zIndex;
        if (z && Number(z) >= 50) el.remove();
      }
    });
    await sleep(300);

    // 1) 建会话 B 并跑完一轮
    await sendPrompt(page, PROMPT_B);
    await waitFor(() => containsText(page, "B ready"), "B reply", 60_000, 400);
    await waitFor(async () => (await rowByTitle(page, "E2E B").count()) > 0, "B title in sidebar", 30_000);
    // 主线程指针（localStorage pi-last-thread）就是 B 的 pi sessionId
    const bSessionId = await page.evaluate(() => localStorage.getItem("pi-last-thread"));
    assert(bSessionId, "B session id not recorded in pi-last-thread");
    console.log(`[e2e] session B ready: ${bSessionId}`);

    // 2) ⌘N 切新会话 A（离开 B）
    await page.keyboard.press("Meta+n");
    await sleep(1000);
    await sendPrompt(page, PROMPT_A);
    await waitFor(() => containsText(page, "A ready"), "A reply", 60_000, 400);
    await waitFor(async () => (await rowByTitle(page, "E2E A").count()) > 0, "A title in sidebar", 30_000);
    console.log("[e2e] session A ready (away from B)");

    // 3) 等到 B 的控制器断开事件订阅
    await sleep(AWAY_MS);
    console.log("[e2e] B controller should be disconnected now");

    // 4) 后台起跑 B 的慢轮（绕过 UI，直接从宿主桥发 prompt）
    await page.evaluate(async (sessionId) => {
      await window.kovaHost.invoke("pi_prompt", {
        requestId: `e2e-slow-${Date.now()}`,
        text: "E2E_SLOW_RUN 请持续输出",
        threadId: sessionId,
        sessionId,
        cwd: null,
      });
    }, bSessionId);
    console.log(`[e2e] background run started for ${bSessionId}`);

    // 5) 侧栏出现 B 的运行指示
    await waitFor(
      async () =>
        (await rowByTitle(page, "E2E B")
          .locator('[data-slot="aui_thread-list-item-running"]')
          .count()) > 0,
      "B running indicator in sidebar",
      30_000,
    );
    await shot(page, "sidebar-running");

    // 6) 点回 B，断言输入框是「暂停」
    await rowByTitle(page, "E2E B").scrollIntoViewIfNeeded();
    await rowByTitle(page, "E2E B")
      .locator('[data-slot="aui_thread-list-item-trigger"]')
      .click();
    try {
      await waitFor(
        async () => (await page.locator(".aui-composer-cancel").count()) > 0,
        "composer pause button after re-entry",
        20_000,
        200,
      );
    } catch (error) {
      const diag = await page.evaluate(async (sid) => {
        let snapshotState = null;
        try {
          const raw = await window.kovaHost.invoke("pi_request", {
            payload: {
              type: "thread_snapshot",
              id: `e2e-snap-${Date.now()}`,
              sessionId: sid,
            },
            timeoutMs: 8000,
          });
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          snapshotState = {
            type: parsed?.type,
            status: parsed?.snapshot?.metadata?.status,
            messages: parsed?.snapshot?.messages?.length,
            seq: parsed?.snapshot?.seq,
          };
        } catch (e) {
          snapshotState = { error: String(e).slice(0, 200) };
        }
        return {
          snapshotState,
          cancel: document.querySelectorAll(".aui-composer-cancel").length,
          send: document.querySelectorAll(".aui-composer-send").length,
          runningDots: document.querySelectorAll(
            '[data-slot="aui_thread-list-item-running"]',
          ).length,
          modelReply: /chunk \d+/.test(document.body.innerText),
        };
      }, bSessionId);
      console.error(`[e2e:diag] ${JSON.stringify(diag)}`);
      await shot(page, "diag");
      throw error;
    }
    // 保持 3s，排除一帧闪烁
    await sleep(3000);
    assert(
      (await page.locator(".aui-composer-cancel").count()) > 0,
      "composer pause button disappeared (run state did not stick)",
    );
    // 播种快照应同时带回在飞 partial：流式文本可见
    await waitFor(() => containsText(page, "chunk "), "streaming text after re-entry", 15_000, 400);
    await shot(page, "composer-pause");
    console.log("[e2e] composer shows pause after re-entry");

    // 停止本轮，避免收尾拖太久
    await page.locator(".aui-composer-cancel").first().click().catch(() => {});

    assert(consoleErrors.length === 0, `renderer errors: ${consoleErrors.join(" | ")}`);
    writeFileSync(
      join(dataDir, "result.json"),
      JSON.stringify({ ok: true, shotsDir, consoleErrors }, null, 2),
    );
    console.log("\nALL PASS");
  } catch (error) {
    const page = app ? await app.firstWindow().catch(() => null) : null;
    if (page) {
      await shot(page, "failure").catch(() => {});
      const text = await page.evaluate(() => document.body.innerText).catch(() => "");
      console.error(`[e2e] failure screenshot dir: ${shotsDir}`);
      console.error(`[e2e] body (tail):\n${text.slice(-3000)}`);
    }
    throw error;
  } finally {
    await app?.close().catch(() => {});
    stopDevServer();
    mock.server.close();
    if (keep) {
      console.log(`[e2e] kept data dir: ${dataDir}`);
    } else {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error(`\nFAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});

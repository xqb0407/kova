#!/usr/bin/env node
/**
 * 文件工具真机端到端（mock OpenAI + 真实 Electron + 真实 sidecar + 真实宿主工具执行）：
 *   node apps/electron/scripts/e2e-file-tools.mjs
 *
 * 覆盖文件工具读写链路：
 *  1. 模型先用 `bash cat` 查看文件，再直接 `edit`（read-state 回填）→ 修改成功；
 *  2. `edit` 后 `read` 返回正文而非 Wasted call；
 *  3. `read` 已有文件后 `write` 覆盖成功。
 * 断言最终文件内容，并确认聊天记录里没有 “read it first” 之类拒绝文案。
 *
 * 隔离纪律：必须同时设 KOVA_DATA_DIR + KOVA_CREDENTIALS_FILE（脚本内部设置）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockOpenAI } from "./mock-openai-server.mjs";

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
const appVersion = JSON.parse(readFileSync(join(electronDir, "package.json"), "utf8")).version;

const reachableAt = async (url) => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return false;
    return (await res.text()).includes("data-boot-splash");
  } catch {
    return false;
  }
};

let nextProc = null;
async function ensureDevServer() {
  if (await reachableAt(devUrl)) {
    console.log(`[e2e] reuse dev server: ${devUrl}`);
    return;
  }
  console.log(`[e2e] starting next dev on ${devUrl} ...`);
  const port = new URL(devUrl).port || "3000";
  nextProc = spawn(
    join(repo, "apps/desktop/node_modules/.bin/next"),
    ["dev", "-p", port],
    { cwd: join(repo, "apps/desktop"), stdio: "inherit", detached: process.platform !== "win32" },
  );
  for (let i = 0; i < 150; i += 1) {
    if (await reachableAt(devUrl)) {
      console.log("[e2e] next dev ready");
      return;
    }
    await sleep(1000);
  }
  stopDevServer();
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
  console.log("[e2e] building electron main ...");
  execFileSync(bunBin, ["run", "--filter", "kova-electron-main", "build"], {
    cwd: repo,
    stdio: "inherit",
  });
}

function checkPrereqs() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) fail("bun not found as an absolute path (set BUN_BIN)");
}

async function waitFor(fn, label, timeoutMs = 60_000, intervalMs = 400) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const bodyText = (page) => page.evaluate(() => document.body.innerText);

async function sendPrompt(page, text) {
  const composer = page.locator(".cm-content").last();
  await waitFor(async () => (await composer.count()) > 0, "composer", 20_000, 200);
  await composer.click();
  await sleep(150);
  await page.keyboard.type(text, { delay: 8 });
  await sleep(200);
  await page.keyboard.press("Enter");
}

async function waitFinalText(page, needle, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await bodyText(page)).includes(needle)) return;
    const approval = page.getByRole("button", { name: /批准|仅这一次/ }).first();
    if ((await approval.count()) > 0) {
      await approval.click().catch(() => {});
      await sleep(300);
      continue;
    }
    await sleep(400);
  }
  throw new Error(`timeout waiting for final text: ${needle}`);
}

async function main() {
  checkPrereqs();
  ensureElectronMain();
  await ensureDevServer();

  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "kova-e2e-file-tools-ws-")));
  writeFileSync(join(workspace, "note.txt"), "hello\n");
  writeFileSync(join(workspace, "existing.txt"), "old\n");
  console.log(`[e2e] workspace: ${workspace}`);

  const mock = await startMockOpenAI({ log: (line) => console.log(line) });
  console.log(`[e2e] mock OpenAI: ${mock.baseUrl}`);

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-file-tools-"));
  const shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  execFileSync(
    bunBin,
    [join(scriptDir, "e2e-session-control-seed.ts"), dataDir, mock.baseUrl, "auto", workspace],
    { stdio: "inherit" },
  );

  let app;
  let failed = false;
  try {
    app = await _electron.launch({
      executablePath: electronPath,
      args: [".", "--dev"],
      cwd: electronDir,
      env: {
        ...process.env,
        KOVA_DATA_DIR: dataDir,
        // 桌面启动即整文件重建 ~/.kova/credentials.json：E2E 必须指到沙箱
        KOVA_CREDENTIALS_FILE: join(dataDir, "shared-credentials.json"),
        KOVA_RUN_LEASE_DIR: join(dataDir, "run-leases"),
        KOVA_WORKER_BIN: bunBin,
        KOVA_WORKER_ARGS: JSON.stringify(["src/index.ts"]),
        KOVA_WORKER_CWD: sidecarDir,
        KOVA_DEV_URL: devUrl,
        KOVA_NO_CRASH_DIALOG: "1",
        PI_CHECKPOINT_DIR: join(dataDir, "checkpoints"),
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
    await sleep(1500);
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

    await sendPrompt(page, "E2E_FILE_TOOLS 按流程修改文件");
    await waitFinalText(page, "FILE_TOOLS_DONE");

    assert(
      readFileSync(join(workspace, "note.txt"), "utf8") === "hi\n",
      `note.txt 未按预期修改：${JSON.stringify(readFileSync(join(workspace, "note.txt"), "utf8"))}`,
    );
    assert(
      readFileSync(join(workspace, "existing.txt"), "utf8") === "new\n",
      `existing.txt 未按预期覆盖：${JSON.stringify(
        readFileSync(join(workspace, "existing.txt"), "utf8"),
      )}`,
    );
    const text = await bodyText(page);
    assert(!text.includes("read it first"), "聊天记录里出现 read it first 拒绝文案");
    assert(!text.includes("refusing to"), "聊天记录里出现 refusing to 拒绝文案");
    if (consoleErrors.length > 0) {
      console.warn(`[e2e] renderer errors: ${JSON.stringify(consoleErrors.slice(0, 8))}`);
    }
    console.log("[e2e] PASS: bash 回填后 edit、edit 后 read 返回正文、read 后 write 均成功");
  } catch (error) {
    failed = true;
    console.error(`[e2e] FAIL: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  } finally {
    try {
      await app?.close();
    } catch {
      /* 已退出 */
    }
    mock.server.close();
    stopDevServer();
    if (!keep && !failed) {
      try {
        rmSync(workspace, { recursive: true, force: true });
        rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    } else {
      console.log(`[e2e] artifacts kept: workspace=${workspace} data=${dataDir} shots=${shotsDir}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

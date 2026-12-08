#!/usr/bin/env node
/**
 * 提问设置 e2e（隔离数据目录 + 真实 Electron 渲染层 + 真实 sidecar）：
 *   node apps/electron/scripts/e2e-question-settings.mjs
 *   或 bun run --filter kova-electron-main e2e:question-settings
 *
 * 覆盖：
 *  1. 设置 → 智能体配置 →「提问设置」三行默认：全局自动 / 目标跳过 / 计划阻塞；
 *  2. 分段组与说明文案有 aria-describedby 关联（当前档位解释可被读屏拿到）；
 *  3. 把全局改成阻塞：aria-pressed 立即更新，并成功写进 sidecar；
 *  4. 重载渲染层后重新进入设置：全局仍是阻塞，目标/计划没有被默认值覆盖。
 *
 * 隔离性同 e2e-file-tree：mkdtemp 的 KOVA_DATA_DIR；优先复用已跑的 next dev。
 */
import { execFileSync, spawn } from "node:child_process";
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

function resolveBun() {
  if (process.env.BUN_BIN) return resolve(process.env.BUN_BIN);
  if (process.versions.bun) return process.execPath;
  try {
    return execFileSync(
      process.platform === "win32" ? "where" : "which",
      ["bun"],
      { encoding: "utf8" },
    )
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
  throw new Error(`next dev did not become reachable at ${devUrl} within 120s`);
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
  const out = join(electronDir, "dist", "main.cjs");
  if (existsSync(out)) return;
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

function checkPrereqs() {
  if (!existsSync(electronPath)) throw new Error(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) {
    throw new Error("bun not found as an absolute path (set BUN_BIN)");
  }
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
    },
    timeout: 60_000,
  });
  const page = await app.firstWindow({ timeout: 60_000 });
  const rendererErrors = [];
  page.on("console", (m) => {
    if (m.type() === "error") {
      rendererErrors.push(m.text().slice(0, 300));
      console.error(`[renderer:error] ${m.text()}`);
    }
  });
  page.on("pageerror", (e) => {
    rendererErrors.push(String(e).slice(0, 300));
    console.error(`[renderer:pageerror] ${String(e)}`);
  });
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
  await sleep(2200);
  const whatsNew = page.getByRole("button", { name: "知道了", exact: true });
  await whatsNew.waitFor({ timeout: 4_000 }).catch(() => {});
  if (await whatsNew.isVisible().catch(() => false)) {
    await whatsNew.click();
    await sleep(300);
  }
  return { app, page, rendererErrors };
}

async function openQuestionSettings(
  page,
  labels = { settings: "设置", agentConfig: "智能体配置", heading: "提问设置" },
) {
  const settingsButton = page
    .getByRole("button", { name: labels.settings, exact: true })
    .first();
  await settingsButton.waitFor({ timeout: 20_000 });
  await settingsButton.click();
  await page.locator('[data-slot="settings-page"]').waitFor({ timeout: 15_000 });
  await page.getByRole("button", { name: labels.agentConfig, exact: true }).click();
  const heading = page.getByRole("heading", { name: labels.heading, exact: true });
  await heading.waitFor({ timeout: 15_000 });
  await heading.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
}

function row(page, label) {
  return page.locator(`[data-setting-label="${label}"]`);
}

function modeButton(page, label, mode) {
  return row(page, label).getByRole("button", { name: mode, exact: true });
}

async function waitPressed(page, label, mode, timeout = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const pressed = await modeButton(page, label, mode)
      .getAttribute("aria-pressed")
      .catch(() => null);
    if (pressed === "true") return;
    await sleep(100);
  }
  throw new Error(`${label} / ${mode} did not become pressed within ${timeout}ms`);
}

async function waitEnabled(page, label, mode, timeout = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await modeButton(page, label, mode).isEnabled().catch(() => false)) return;
    await sleep(100);
  }
  throw new Error(`${label} / ${mode} stayed disabled (settings not hydrated?)`);
}

async function shot(page, shotsDir, name) {
  await page.screenshot({ path: join(shotsDir, `${name}.png`) });
}

let dataDir = "";
let shotsDir = "";
let app = null;
let rendererErrors = [];

async function run() {
  checkPrereqs();
  await ensureDevServer();
  ensureElectronMain();

  dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-question-settings-data-"));
  shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-question-settings-shots-"));
  console.log(`[e2e] data: ${dataDir}`);
  console.log(`[e2e] shots: ${shotsDir}`);

  ({ app, rendererErrors } = await launch(dataDir));
  const page = await app.firstWindow();
  await openQuestionSettings(page);

  // 1) 默认三档
  await waitEnabled(page, "全局默认", "自动");
  await waitPressed(page, "全局默认", "自动");
  await waitPressed(page, "目标模式", "跳过");
  await waitPressed(page, "计划模式", "阻塞");
  console.log("[e2e] defaults OK");

  // 2) 说明关联：分段组 aria-describedby 指向当前档位解释
  const group = row(page, "全局默认").getByRole("group");
  const describedBy = await group.getAttribute("aria-describedby");
  assert(
    describedBy === "question-setting-defaultMode-desc",
    `unexpected aria-describedby: ${describedBy}`,
  );
  const descText = await page.locator(`#${describedBy}`).innerText();
  assert(
    descText.includes("由 Agent 根据问题判断是否等待回答"),
    `unexpected auto description: ${descText}`,
  );
  console.log("[e2e] aria-describedby OK");

  await shot(page, shotsDir, "defaults");
  await page
    .getByRole("group", { name: "全局默认" })
    .getByRole("button", { name: "阻塞", exact: true })
    .click();
  await waitPressed(page, "全局默认", "阻塞");
  const blockedDesc = await page.locator(`#${describedBy}`).innerText();
  assert(
    blockedDesc.includes("提问卡必须作答后才继续"),
    `description did not follow mode: ${blockedDesc}`,
  );
  // 本地 sidecar 保存很快；留出 IPC + kv 落盘时间
  await sleep(1200);
  await shot(page, shotsDir, "blocked");
  console.log("[e2e] save blocked OK");

  // 3) 重载后仍是阻塞，且目标/计划没有被默认值覆盖
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(2200);
  const whatsNew = page.getByRole("button", { name: "知道了", exact: true });
  await whatsNew.waitFor({ timeout: 4_000 }).catch(() => {});
  if (await whatsNew.isVisible().catch(() => false)) await whatsNew.click();
  await openQuestionSettings(page);
  await waitEnabled(page, "全局默认", "阻塞");
  await waitPressed(page, "全局默认", "阻塞");
  await waitPressed(page, "目标模式", "跳过");
  await waitPressed(page, "计划模式", "阻塞");
  await shot(page, shotsDir, "after-reload");
  console.log("[e2e] persistence OK");

  // 4) 英文界面：标题、三行、档位与说明都要跟着 locale 走。
  // 不 reload：应用 beforeunload 会把内存里的中文偏好写回 localStorage，
  // 覆盖测试预设；改为派发 storage 事件，走应用自己的跨窗口同步通道。
  await page.evaluate(() => {
    const raw = localStorage.getItem("ui.prefs");
    const prefs = raw ? JSON.parse(raw) : {};
    const next = JSON.stringify({ ...prefs, locale: "en" });
    localStorage.setItem("ui.prefs", next);
    window.dispatchEvent(
      new StorageEvent("storage", { key: "ui.prefs", newValue: next }),
    );
  });
  await page
    .getByRole("heading", { name: "Question settings", exact: true })
    .waitFor({ timeout: 10_000 });
  await page.waitForTimeout(300);
  await waitEnabled(page, "Global default", "Block");
  await waitPressed(page, "Global default", "Block");
  await waitPressed(page, "Goal mode", "Skip");
  await waitPressed(page, "Plan mode", "Block");
  const enDesc = await page
    .locator("#question-setting-defaultMode-desc")
    .innerText();
  assert(
    enDesc.includes("must be answered before the run continues"),
    `unexpected English description: ${enDesc}`,
  );
  await shot(page, shotsDir, "after-reload-en");
  console.log("[e2e] english UI OK");

  assert(
    rendererErrors.length === 0,
    `renderer errors during run: ${rendererErrors.join(" | ")}`,
  );
  console.log(
    JSON.stringify({ defaults: true, ariaDescribedBy: true, persisted: true, english: true }),
  );
}

try {
  await run();
  console.log(`PASS: question settings e2e (shots: ${shotsDir})`);
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  if (app) {
    try {
      const page = await app.firstWindow();
      await shot(page, shotsDir || tmpdir(), "failure");
    } catch {
      /* 已退出 */
    }
  }
  console.error(`[e2e] kept data: ${dataDir}`);
  console.error(`[e2e] shots: ${shotsDir}`);
  process.exitCode = 1;
} finally {
  if (app) {
    try {
      await app.close();
    } catch {
      /* 已退出 */
    }
  }
  stopDevServer();
  if (!keep && process.exitCode !== 1 && dataDir) {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

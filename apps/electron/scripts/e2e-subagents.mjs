#!/usr/bin/env node
/**
 * 内置子智能体编辑 e2e（隔离数据目录 + 真实 Electron 渲染层 + 真实 sidecar）：
 *   node apps/electron/scripts/e2e-subagents.mjs
 *
 * 覆盖「内置 Agent 可自定义编辑」的主路径：
 *  1. 插件/技能 → 管理 → 子智能体：内置 Explorer 行有「编辑」入口；
 *  2. 编辑内置：名称锁定（disabled）、轮次上限可改；改成 61 保存；
 *  3. 重载渲染层后重新进入：覆盖持久化，行上出现「恢复出厂定义」；
 *  4. 恢复出厂定义 → 重载 → 覆盖消失，轮次上限回到出厂值 60。
 *
 * 隔离性同 e2e-question-settings：mkdtemp 的 KOVA_DATA_DIR，优先复用已跑的
 * next dev；启动实例必须同时设 KOVA_CREDENTIALS_FILE（见下方 launch）。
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
      console.error(`[renderer:error] ${m.text()} ${m.text().includes("Maximum update depth") ? "[MAX-DEPTH]" : ""}`);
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

async function shot(page, shotsDir, name) {
  await page.screenshot({ path: join(shotsDir, `${name}.png`) });
}

/** 侧栏 → 插件 / 技能 → 管理（默认落子智能体分段） */
async function openSubagentsManage(page) {
  const entry = page.getByRole("button", { name: "插件 / 技能", exact: true });
  await entry.waitFor({ timeout: 20_000 });
  await entry.click();
  const manage = page.getByRole("button", { name: "管理", exact: true });
  await manage.waitFor({ timeout: 20_000 });
  await manage.click();
  // 内置区块加载依赖 sidecar 清单；给足冷启动时间
  const explorer = page.getByText("Explorer", { exact: true });
  await explorer.first().waitFor({ timeout: 40_000 });
}

/** 内置 Explorer 的行卡（行根 = div.group.bg-background，ancestors 不在集合内） */
function explorerRow(page) {
  return page
    .locator("div.group.bg-background")
    .filter({ has: page.getByText("Explorer", { exact: true }) })
    .first();
}

async function openExplorerEditor(page) {
  const row = explorerRow(page);
  await row.hover();
  await row.getByRole("button", { name: "编辑", exact: true }).click();
  await page
    .getByRole("button", { name: "保存", exact: true })
    .waitFor({ timeout: 15_000 });
}

async function maxTurnsValue(page) {
  return page.locator('input[inputmode="numeric"]').first().inputValue();
}

async function waitForResetButton(page, present, timeout = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const count = await explorerRow(page)
      .getByRole("button", { name: "恢复出厂定义", exact: true })
      .count()
      .catch(() => 0);
    if (present ? count > 0 : count === 0) return;
    await sleep(100);
  }
  throw new Error(`reset button did not become ${present ? "present" : "absent"}`);
}

/** 按当前值找输入框（输入是受控组件，value 不是 attribute，getByDisplayValue 不可用） */
async function inputWithValue(page, value) {
  const inputs = page.locator('input:not([type="hidden"]), textarea');
  const count = await inputs.count();
  for (let i = 0; i < count; i += 1) {
    const current = await inputs.nth(i).inputValue().catch(() => null);
    if (current === value) return inputs.nth(i);
  }
  return null;
}

async function backToList(page) {
  await page.getByRole("button", { name: "返回", exact: true }).click();
  await explorerRow(page).waitFor({ timeout: 15_000 });
}

let dataDir = "";
let shotsDir = "";
let app = null;
let rendererErrors = [];

async function run() {
  checkPrereqs();
  await ensureDevServer();
  ensureElectronMain();

  dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-subagents-data-"));
  shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-subagents-shots-"));
  console.log(`[e2e] data: ${dataDir}`);
  console.log(`[e2e] shots: ${shotsDir}`);

  ({ app, rendererErrors } = await launch(dataDir));
  const page = await app.firstWindow();
  await openSubagentsManage(page);

  // 1) 内置 Explorer：编辑入口存在、打开后名称锁定、出厂 maxTurns=60
  const row = explorerRow(page);
  assert((await row.count()) === 1, "Explorer builtin row missing");
  await row.hover();
  const editBtn = row.getByRole("button", { name: "编辑", exact: true });
  assert((await editBtn.count()) === 1, "builtin row has no edit button");
  await shot(page, shotsDir, "builtin-list");
  await editBtn.click();

  let nameInput = null;
  for (let i = 0; i < 50 && !nameInput; i += 1) {
    nameInput = await inputWithValue(page, "Explorer");
    if (!nameInput) await sleep(100);
  }
  assert(nameInput, "builtin editor name input not found");
  assert(await nameInput.isDisabled(), "builtin name input should be disabled");
  await page
    .getByText("内置 Agent 不能改名", { exact: false })
    .first()
    .waitFor({ timeout: 5_000 });
  assert((await maxTurnsValue(page)) === "60", "unexpected shipped maxTurns");
  await page.getByRole("button", { name: "保存", exact: true }).waitFor();
  await shot(page, shotsDir, "builtin-editor");
  console.log("[e2e] builtin editor opens, name locked OK");

  // 2) 改成 61 保存 → 回列表出现「恢复出厂定义」
  await page.locator('input[inputmode="numeric"]').first().fill("61");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await explorerRow(page).waitFor({ timeout: 15_000 });
  await waitForResetButton(page, true);
  await shot(page, shotsDir, "builtin-overridden");
  console.log("[e2e] save builtin override OK");

  // 3) 重载渲染层：覆盖持久化（kv），编辑器读回 61
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(2200);
  await openSubagentsManage(page);
  await waitForResetButton(page, true, 30_000);
  await openExplorerEditor(page);
  assert((await maxTurnsValue(page)) === "61", "override did not survive reload");
  await backToList(page);
  console.log("[e2e] override persisted across reload OK");

  // 4) 恢复出厂定义 → 重载 → 覆盖消失，maxTurns 回到 60
  await explorerRow(page).hover();
  await explorerRow(page)
    .getByRole("button", { name: "恢复出厂定义", exact: true })
    .click();
  await page
    .getByRole("button", { name: "确认恢复出厂定义", exact: true })
    .click();
  await waitForResetButton(page, false);
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(2200);
  await openSubagentsManage(page);
  const resetAfter = await explorerRow(page)
    .getByRole("button", { name: "恢复出厂定义", exact: true })
    .count()
    .catch(() => 0);
  assert(resetAfter === 0, "override still present after reset + reload");
  await openExplorerEditor(page);
  assert((await maxTurnsValue(page)) === "60", "maxTurns did not return to shipped value");
  await backToList(page);
  await shot(page, shotsDir, "builtin-reset");
  console.log("[e2e] reset to factory definition OK");

  assert(
    rendererErrors.length === 0,
    `renderer errors during run: ${rendererErrors.join(" | ")}`,
  );
  console.log(
    JSON.stringify({ edit: true, persisted: true, reset: true }),
  );
}

try {
  await run();
  console.log(`PASS: subagents builtin edit e2e (shots: ${shotsDir})`);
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

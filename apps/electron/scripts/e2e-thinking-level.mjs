/**
 * 思考档位显示 E2E（隔离数据目录 + 真实 Electron 渲染层 + 真实 sidecar）：
 *   node apps/electron/scripts/e2e-thinking-level.mjs
 *   或 bun run --filter kova-electron-main e2e:thinking-level
 *
 * 回归目标（显示层 bug）：
 *  默认档位 max、当前模型最高只支持 high 时，对话页模型选择器的滑杆与档位
 *  文字必须显示「高」并落在最高档——不能因为 levels.indexOf(max) === -1 被
 *  Math.max(0, ...) 折成第 0 档「关闭」。同时验证切到支持 max 的模型显示
 *  「最高」、切回 capped 模型仍是「高」（不会被误钉成会话级档位）。
 *
 * 做法：种一个 keyless 自定义 provider，两个模型分别借用内置目录同名模型的
 * thinkingLevelMap（gpt-5 最高 high / gpt-5.6-sol 支持 max），默认档位种 max。
 *
 * 隔离性同 e2e-question-settings：mkdtemp 的 KOVA_DATA_DIR；优先复用已跑的
 * next dev，没有则临时起一个。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
const devUrl = process.env.KOVA_DEV_URL ?? "http://localhost:3000";
const keep = process.env.KEEP === "1";
const appVersion = JSON.parse(
  readFileSync(join(electronDir, "package.json"), "utf8"),
).version;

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
      KOVA_AUTOMATION_INPROC: "1",
    },
    timeout: 60_000,
  });
  const page = await app.firstWindow({ timeout: 60_000 });
  const rendererErrors = [];
  page.on("console", (m) => {
    if (m.type() === "error") rendererErrors.push(m.text().slice(0, 300));
  });
  page.on("pageerror", (e) => rendererErrors.push(`pageerror: ${String(e).slice(0, 300)}`));

  await page.waitForLoadState("domcontentloaded");
  await sleep(1500);
  // 隔离库 localStorage 是空的：跳过首启引导，固定中文（用例按中文字面量定位）；
  // 预置 changelog 已读，避免启动 2s 后弹窗盖住选择器。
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
  await sleep(2200);
  const whatsNew = page.getByRole("button", { name: "知道了", exact: true });
  await whatsNew.waitFor({ timeout: 4_000 }).catch(() => {});
  if (await whatsNew.isVisible().catch(() => false)) {
    await whatsNew.click();
    await sleep(300);
  }
  // 兜底清掉首启全屏覆盖层（与 e2e-chat 同款）
  await page.evaluate(() => {
    for (const el of document.querySelectorAll("div.fixed.inset-0")) {
      const z = getComputedStyle(el).zIndex;
      if (z && Number(z) >= 50) el.remove();
    }
  });
  return { app, page, rendererErrors };
}

/** 面板快照：标题右侧档位文字 + 滑杆 aria 值 */
async function panelState(page) {
  return page.evaluate(() => {
    const title = [...document.querySelectorAll("span")].find(
      (el) => el.textContent?.trim() === "思考深度",
    );
    const row = title?.parentElement;
    const labels = row
      ? [...row.querySelectorAll("span")]
          .map((s) => s.textContent?.trim())
          .filter(Boolean)
      : [];
    const slider = document.querySelector('[role="slider"]');
    return {
      level: labels.find((t) => t !== "思考深度") ?? null,
      sliderNow: slider?.getAttribute("aria-valuenow") ?? null,
      sliderMax: slider?.getAttribute("aria-valuemax") ?? null,
      sliderText: slider?.getAttribute("aria-valuetext") ?? null,
    };
  });
}

async function waitPanelLevel(page, level, timeout = 15_000) {
  await page.waitForFunction(
    (expected) => {
      const title = [...document.querySelectorAll("span")].find(
        (el) => el.textContent?.trim() === "思考深度",
      );
      const row = title?.parentElement;
      if (!row) return false;
      return [...row.querySelectorAll("span")].some(
        (s) => s.textContent?.trim() === expected,
      );
    },
    level,
    { timeout },
  );
}

async function openPicker(page, modelName) {
  const trigger = page.locator(`button[title="${modelName}"]`).first();
  await trigger.waitFor({ timeout: 30_000 });
  await trigger.click();
  await page.getByText("思考深度", { exact: true }).waitFor({ timeout: 15_000 });
}

let dataDir = "";
let shotsDir = "";
let app = null;
let page = null;
let rendererErrors = [];

async function run() {
  checkPrereqs();
  await ensureDevServer();
  ensureElectronMain();

  dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-thinking-data-"));
  shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-thinking-shots-"));
  console.log(`[e2e] data: ${dataDir}`);
  console.log(`[e2e] shots: ${shotsDir}`);
  execFileSync(bunBin, [join(scriptDir, "e2e-thinking-level-seed.ts"), dataDir], {
    stdio: "inherit",
  });

  ({ app, page, rendererErrors } = await launch(dataDir));

  // 1) 默认 max + 模型最高 high：显示「高」，滑杆落在最高档（4/4）
  await openPicker(page, "GPT-5 (capped)");
  await waitPanelLevel(page, "高");
  const capped = await panelState(page);
  console.log("[e2e] capped model:", JSON.stringify(capped));
  assert(capped.level === "高", `capped model should show 高, got ${capped.level}`);
  assert(
    capped.sliderText === "高",
    `capped slider aria-valuetext should be 高, got ${capped.sliderText}`,
  );
  assert(
    capped.sliderNow === capped.sliderMax,
    `capped slider should sit at top (${capped.sliderMax}), got ${capped.sliderNow}`,
  );
  await page.screenshot({ path: join(shotsDir, "01-capped-high.png") });

  // 2) 切到支持 max 的模型：显示「最高」，滑杆落在最高档（6/6）
  await page.getByText("GPT-5.6 Sol (max)", { exact: true }).first().click();
  await page.locator('button[title="GPT-5.6 Sol (max)"]').first().waitFor({ timeout: 15_000 });
  await openPicker(page, "GPT-5.6 Sol (max)");
  await waitPanelLevel(page, "最高");
  const maxCapable = await panelState(page);
  console.log("[e2e] max-capable model:", JSON.stringify(maxCapable));
  assert(
    maxCapable.level === "最高",
    `max-capable model should show 最高, got ${maxCapable.level}`,
  );
  assert(
    maxCapable.sliderText === "最高",
    `max-capable slider aria-valuetext should be 最高, got ${maxCapable.sliderText}`,
  );
  assert(
    maxCapable.sliderNow === maxCapable.sliderMax,
    `max-capable slider should sit at top, got ${maxCapable.sliderNow}/${maxCapable.sliderMax}`,
  );
  await page.screenshot({ path: join(shotsDir, "02-max-capable.png") });

  // 3) 切回 capped 模型：仍显示「高」（不因切换被钉成会话级档位）
  await page.getByText("GPT-5 (capped)", { exact: true }).first().click();
  await page.locator('button[title="GPT-5 (capped)"]').first().waitFor({ timeout: 15_000 });
  await openPicker(page, "GPT-5 (capped)");
  await waitPanelLevel(page, "高");
  const back = await panelState(page);
  console.log("[e2e] back to capped:", JSON.stringify(back));
  assert(back.level === "高", `back to capped model should show 高, got ${back.level}`);
  await page.screenshot({ path: join(shotsDir, "03-back-to-capped.png") });

  assert(
    rendererErrors.length === 0,
    `renderer errors during run: ${rendererErrors.join(" | ")}`,
  );
  console.log(
    JSON.stringify({
      cappedShowsHigh: true,
      maxCapableShowsMax: true,
      switchBackShowsHigh: true,
    }),
  );
}

try {
  await run();
  console.log(`PASS: thinking level display e2e (shots: ${shotsDir})`);
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  if (page) {
    try {
      await page.screenshot({ path: join(shotsDir || tmpdir(), "failure.png") });
      const text = await page.evaluate(() => document.body?.innerText?.slice(0, 2000));
      console.error(`[e2e] body text:\n${text}`);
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

#!/usr/bin/env node
/**
 * 右侧面板性能采样（隔离数据目录 + 真实 Electron + 真实渲染层 + 真实 git）：
 *   node apps/electron/scripts/e2e-panel-perf.mjs
 *   或 bun run --filter kova-electron-main e2e:panel-perf
 *
 * 场景：一个改动 60 个文件的仓库 → 打开「审查」标签（ChangesPanel）→ 全部展开
 * → 滚动 → 全部收起，记录：
 *  - 打开标签到文件列表可交互的耗时；
 *  - 全部展开/收起的耗时与长任务（PerformanceObserver longtask）数量/最大值/总和；
 *  - 滚动期间的长任务；
 *  - 展开前后的 JS 堆占用（Chromium performance.memory，取不到则 null）。
 *
 * 这是**诊断型**用例（像 e2e-scroll）：输出数值供改前/改后对照，阈值只挡挂死
 * （打开 10s / 展开 20s 这类明显异常），不做严格的性能门禁。
 *
 * 沙箱纪律：必须同时设 KOVA_DATA_DIR + KOVA_CREDENTIALS_FILE。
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

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
const devUrl = process.env.KOVA_DEV_URL ?? "http://localhost:3000";
const keep = process.env.KEEP === "1";
/** 吞吐：文件数 / 每文件行数 / 每文件改动行数 */
const FILE_COUNT = 60;
const LINES_PER_FILE = 60;
const CHANGED_LINES = 30;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, message) => {
  if (!cond) throw new Error(message);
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
const appVersion = JSON.parse(
  readFileSync(join(electronDir, "package.json"), "utf8"),
).version;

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
    {
      cwd: join(repo, "apps/desktop"),
      stdio: "inherit",
      detached: process.platform !== "win32",
    },
  );
  for (let i = 0; i < 150; i += 1) {
    if (await reachableAt(devUrl)) {
      console.log("[e2e] next dev ready");
      return;
    }
    await sleep(1000);
  }
  throw new Error(`next dev not reachable at ${devUrl} within 150s`);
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
    /* already gone */
  }
  nextProc = null;
}

function ensureElectronMain() {
  const out = join(electronDir, "dist", "main.cjs");
  if (existsSync(out)) return;
  console.log("[e2e] building electron main ...");
  execFileSync(process.execPath, ["scripts/build.mjs"], {
    cwd: electronDir,
    stdio: "inherit",
  });
}

function checkPrereqs() {
  if (!existsSync(electronPath)) throw new Error(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) throw new Error("bun not found (set BUN_BIN)");
}

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

function commit(dir, message) {
  git(
    dir,
    "-c",
    "user.email=e2e@e2e",
    "-c",
    "user.name=e2e",
    "commit",
    "-q",
    "-m",
    message,
  );
}

function fileLines(tag, count) {
  return Array.from(
    { length: count },
    (_, i) => `export const ${tag}_${i} = "line ${i}";`,
  );
}

/** 造仓库：60 文件各 60 行 → 提交 → 每文件改 30 行 */
function makeRepo(base) {
  const dir = join(base, "repo");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  for (let f = 0; f < FILE_COUNT; f += 1) {
    const name = `mod-${String(f).padStart(2, "0")}.ts`;
    writeFileSync(join(dir, name), `${fileLines(`v${f}`, LINES_PER_FILE).join("\n")}\n`);
  }
  git(dir, "add", "-A");
  commit(dir, "init");
  for (let f = 0; f < FILE_COUNT; f += 1) {
    const name = `mod-${String(f).padStart(2, "0")}.ts`;
    const lines = fileLines(`v${f}`, LINES_PER_FILE);
    for (let i = 0; i < CHANGED_LINES; i += 1) {
      const at = 10 + i;
      lines[at] = `export const v${f}_${at} = "changed ${f}-${at}";`;
    }
    writeFileSync(join(dir, name), `${lines.join("\n")}\n`);
  }
  return realpathSync(dir);
}

async function launchApp(dataDir) {
  const app = await _electron.launch({
    executablePath: electronPath,
    args: [".", "--dev"],
    cwd: electronDir,
    env: {
      ...process.env,
      KOVA_DATA_DIR: dataDir,
      // 桌面启动即整文件重建用户级 credentials.json：E2E 必须指到沙箱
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
    if (m.type() === "error") console.log(`[renderer:error] ${m.text().slice(0, 300)}`);
  });
  page.on("pageerror", (e) => console.log(`[renderer:pageerror] ${String(e).slice(0, 300)}`));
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
  await sleep(2200);
  const whatsNew = page.getByRole("button", { name: "知道了", exact: true });
  if (await whatsNew.isVisible().catch(() => false)) {
    await whatsNew.click().catch(() => {});
    await sleep(300);
  }
  return { app, page };
}

async function main() {
  checkPrereqs();
  ensureElectronMain();
  await ensureDevServer();

  const base = mkdtempSync(join(tmpdir(), "kova-e2e-panel-perf-"));
  const repoDir = makeRepo(base);
  const dataDir = join(base, "data");
  mkdirSync(dataDir, { recursive: true });
  execFileSync(
    bunBin,
    [join(scriptDir, "e2e-panel-perf-seed.ts"), dataDir, repoDir],
    { stdio: "inherit" },
  );

  let app = null;
  let passed = false;
  try {
    const launched = await launchApp(dataDir);
    app = launched.app;
    const page = launched.page;

    const expandSidebarGroups = async () => {
      const selector = "[data-project-drop-id], [data-project-drop]";
      for (let round = 0; round < 3; round += 1) {
        const headers = await page.locator(selector).all();
        for (const header of headers) {
          const expanded = await header.getAttribute("aria-expanded").catch(() => null);
          if (expanded === "false") await header.click().catch(() => {});
        }
        await sleep(250);
      }
    };

    await expandSidebarGroups();
    const row = page
      .locator('[data-slot="aui_thread-list-item"]', { hasText: "E2E 面板性能" })
      .first();
    await row.waitFor({ state: "visible", timeout: 20_000 });
    await row.click();
    await sleep(1200);

    // 打开面板 → 新标签 → 审查
    await page.evaluate(() => window.dispatchEvent(new Event("agent-panel:open")));
    await sleep(600);
    await page.getByRole("button", { name: "新标签", exact: true }).click();

    // 长任务探针（滚动/展开期间的卡顿帧）
    await page.evaluate(() => {
      window.__panelPerf = { long: [] };
      try {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            window.__panelPerf.long.push({ start: entry.startTime, duration: entry.duration });
          }
        });
        observer.observe({ entryTypes: ["longtask"] });
        window.__panelPerfObserver = observer;
      } catch {
        /* 环境不支持 longtask：只报 0 */
      }
    });
    const readLong = () =>
      page.evaluate(() => {
        const list = window.__panelPerf?.long ?? [];
        window.__panelPerf.long = [];
        return {
          count: list.length,
          max: list.reduce((m, e) => Math.max(m, e.duration), 0),
          total: list.reduce((s, e) => s + e.duration, 0),
        };
      });
    const heapMb = () =>
      page.evaluate(() => {
        const m = performance.memory;
        return m ? Math.round((m.usedJSHeapSize / (1024 * 1024)) * 10) / 10 : null;
      });

    const panel = page.locator('[data-slot="changes-panel"]').first();
    const sectionSel = '[data-slot="review-file-section"]';
    /**
     * 真正「挂载完成」的区块数：折叠行只有约 44px 高，展开后 diff 内容会把
     * 区块撑到几百 px。只数 aria-expanded 会把「状态已翻、diff 还没挂」的
     * 窗口算进耗时，数字偏乐观。
     */
    const mountedSections = () =>
      page.evaluate(
        (sel) =>
          Array.from(document.querySelectorAll(sel)).filter(
            (el) => el.getBoundingClientRect().height > 100,
          ).length,
        sectionSel,
      );

    const openStart = Date.now();
    await page.getByRole("menuitem", { name: "审查", exact: true }).click();
    await panel.waitFor({ timeout: 30_000 });
    await page.waitForFunction(
      (sel) => document.querySelectorAll(sel).length >= 1,
      sectionSel,
      { timeout: 30_000 },
    );
    // 超过 12 个文件时全部默认收起（AUTO_EXPAND_FILES），打开耗时只算到
    // 文件清单可交互；diff 的挂载成本放到「全部展开」里量
    await page.waitForFunction(
      (sel) => document.querySelectorAll(sel).length >= 1,
      sectionSel,
      { timeout: 30_000 },
    );
    const sectionCount = await page.locator(sectionSel).count();
    const openMs = Date.now() - openStart;
    const openLong = await readLong();
    assert(sectionCount === FILE_COUNT, `expected ${FILE_COUNT} review sections, got ${sectionCount}`);

    const heapBefore = await heapMb();

    // 全部展开：等到所有区块高度撑开（diff 挂载完成）
    const expandStart = Date.now();
    await page.getByRole("button", { name: "审查选项" }).click();
    await page.getByRole("menuitem", { name: "全部展开", exact: true }).click();
    await page.waitForFunction(
      (sel) =>
        Array.from(document.querySelectorAll(sel)).filter(
          (el) => el.getBoundingClientRect().height > 100,
        ).length >= 1,
      sectionSel,
      { timeout: 5_000 },
    );
    await page.waitForFunction(
      ({ sel, total }) =>
        Array.from(document.querySelectorAll(sel)).filter(
          (el) => el.getBoundingClientRect().height > 100,
        ).length >= total,
      { sel: sectionSel, total: FILE_COUNT },
      { timeout: 20_000 },
    );
    const expandMs = Date.now() - expandStart;
    const expandLong = await readLong();
    const heapAfter = await heapMb();

    // 滚动（面板 diff 区）
    const box = await panel.boundingBox();
    if (box) {
      const x = box.x + Math.min(240, box.width / 2);
      const y = box.y + Math.min(box.height / 2, 400);
      await page.mouse.move(x, y);
      for (let i = 0; i < 12; i += 1) {
        await page.mouse.wheel(0, i % 2 === 0 ? 600 : -600);
        await sleep(80);
      }
    }
    const scrollLong = await readLong();

    // 全部收起
    const collapseStart = Date.now();
    await page.getByRole("button", { name: "审查选项" }).click();
    await page.getByRole("menuitem", { name: "全部收起", exact: true }).click();
    await page.waitForFunction(
      (sel) => document.querySelectorAll(`${sel} [aria-expanded="true"]`).length === 0,
      sectionSel,
      { timeout: 20_000 },
    );
    const collapseMs = Date.now() - collapseStart;
    const collapseLong = await readLong();

    const result = {
      files: sectionCount,
      openMs,
      openLongTasks: openLong,
      expandAllMs: expandMs,
      expandLongTasks: expandLong,
      collapseAllMs: collapseMs,
      collapseLongTasks: collapseLong,
      scrollLongTasks: scrollLong,
      heapMb: { before: heapBefore, after: heapAfter },
      note: "diagnostic: longtask 需要页面有用户手势/渲染活动；阈值只挡挂死",
    };
    console.log(JSON.stringify(result, null, 2));
    assert(openMs < 10_000, `open review panel too slow: ${openMs}ms`);
    assert(expandMs < 20_000, `expand all too slow: ${expandMs}ms`);
    console.log("[e2e:panel-perf] PASS");
    passed = true;
  } finally {
    try {
      await app?.close();
    } catch {
      /* ignore */
    }
    stopDevServer();
    if (passed && !keep) {
      try {
        rmSync(base, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    } else {
      console.error(`[e2e] kept sandbox for diagnosis: ${base}`);
    }
  }
}

await main();

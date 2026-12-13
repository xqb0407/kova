#!/usr/bin/env node
/**
 * 快捷命令 + 终端分屏/配色 e2e（真实 Electron 渲染层 + 隔离数据目录）：
 *   node apps/electron/scripts/e2e-terminal-commands.mjs
 *   bun run --filter kova-electron-main e2e:terminal-commands
 *
 * 覆盖：
 *  1. terminal_actions_list/save/delete IPC + SQLite 往返；
 *  2. Header 快捷命令组合按钮一键执行，打开底部终端；
 *  3. 底部终端左右/上下分屏（.xterm 数量递增）；
 *  4. 终端配色 Popover 切换深色，根节点 --terminal-bg 跟随；
 *  5. 添加弹窗 UI 保存后 DB 可读，再用 IPC 清理。
 *
 * 隔离纪律：必须同时设 KOVA_DATA_DIR + KOVA_CREDENTIALS_FILE（脚本内部设置）。
 * 前置：dev server（默认 http://localhost:3000）可用；当前不能已有同 app
 * 单实例在跑（Electron 单实例锁会拒绝二次启动）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdtempSync,
  rmSync,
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

const requireFromRepo = createRequire(join(repo, "package.json"));
const { _electron } = requireFromRepo("playwright-core");
const requireFromElectron = createRequire(join(electronDir, "package.json"));
const electronPath = requireFromElectron("electron");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, message) => {
  if (!cond) throw new Error(message);
};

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
  assert(bunBin, "bun not found as absolute path (set BUN_BIN)");
  console.log("[e2e] starting next dev ...");
  nextProc = spawn(bunBin, ["run", "dev"], {
    cwd: join(repo, "apps", "desktop"),
    env: { ...process.env, PORT: "3000" },
    stdio: "ignore",
    detached: process.platform !== "win32",
  });
  for (let i = 0; i < 120; i += 1) {
    await sleep(1000);
    if (await reachable()) return;
  }
  throw new Error(`dev server not reachable: ${devUrl}`);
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
    /* already exited */
  }
  nextProc = null;
}

async function launch(dataDir) {
  if (!existsSync(electronPath)) {
    throw new Error(`electron binary not found: ${electronPath}`);
  }
  const app = await _electron.launch({
    executablePath: electronPath,
    args: [".", "--dev"],
    cwd: electronDir,
    env: {
      ...process.env,
      KOVA_DATA_DIR: dataDir,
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
  const errors = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text().slice(0, 300));
  });
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
  await page.waitForLoadState("domcontentloaded");
  await sleep(1200);
  await page.evaluate(() => {
    try {
      localStorage.setItem("onboarding.completed.v1", "1");
      const raw = localStorage.getItem("ui.prefs");
      const prefs = raw ? JSON.parse(raw) : {};
      localStorage.setItem("ui.prefs", JSON.stringify({ ...prefs, locale: "zh" }));
    } catch {
      /* ignore */
    }
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(1800);
  const whatsNew = page.getByRole("button", { name: "知道了", exact: true });
  await whatsNew.waitFor({ timeout: 3_000 }).catch(() => {});
  if (await whatsNew.isVisible().catch(() => false)) {
    await whatsNew.click();
    await sleep(250);
  }
  return { app, page, errors };
}

async function invoke(page, cmd, args = {}) {
  return page.evaluate(
    async ({ cmd, args }) => window.kovaHost.invoke(cmd, args),
    { cmd, args },
  );
}

async function main() {
  await ensureDevServer();
  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-terminal-"));
  const name = `E2E 快捷命令 ${Date.now()}`;
  const marker = join(dataDir, "action-ran.marker");
  let app = null;
  let page = null;
  const errors = [];
  try {
    ({ app, page } = await launch(dataDir));
    console.log("[e2e] app launched");

    // 1. IPC + SQLite
    const list0 = await invoke(page, "terminal_actions_list");
    assert(list0?.ok === true, `terminal_actions_list failed: ${JSON.stringify(list0)}`);
    assert(Array.isArray(list0.value?.actions), "terminal_actions_list shape");

    const saved = await invoke(page, "terminal_actions_save", {
      name,
      icon: "play",
      command: `touch ${JSON.stringify(marker)}`,
    });
    assert(saved?.ok === true, `terminal_actions_save failed: ${JSON.stringify(saved)}`);
    assert(
      saved.value.actions.some((a) => a.name === name && a.icon === "play"),
      "saved action not returned",
    );

    // 2. Header 一键执行 primary
    const runBtn = page.locator('[data-slot="terminal-command-run"]');
    await runBtn.waitFor({ timeout: 8_000 });
    await runBtn.click();
    const dock = page.locator("[data-terminal-dock]");
    await dock.waitFor({ timeout: 8_000 });
    await page.locator("[data-terminal-dock] .xterm").first().waitFor({ timeout: 8_000 });
    for (let i = 0; i < 20 && !existsSync(marker); i += 1) await sleep(500);
    assert(existsSync(marker), "快捷命令没有真正在终端执行（marker 未生成）");

    // 3. 分屏：左右 + 上下
    const dockScope = page.locator("[data-terminal-dock]");
    await dockScope.getByRole("button", { name: "左右分屏" }).click();
    await sleep(600);
    assert(
      (await dockScope.locator(".xterm").count()) >= 2,
      "左右分屏后没有出现第二个 xterm",
    );
    await dockScope.getByRole("button", { name: "上下分屏" }).click();
    await sleep(600);
    assert(
      (await dockScope.locator(".xterm").count()) >= 3,
      "上下分屏后没有出现第三个 xterm",
    );

    // 4. 配色
    await dockScope.getByRole("button", { name: "终端配色" }).click();
    await page.getByText("深色", { exact: true }).click();
    await sleep(300);
    const bg = await page.evaluate(() =>
      document.documentElement.style.getPropertyValue("--terminal-bg"),
    );
    assert(bg.trim() === "#18181b", `terminal bg expected #18181b, got ${bg}`);

    // 5. 右侧面板终端：同一套分屏/配色
    await dockScope.getByRole("button", { name: "终端面板菜单" }).click();
    await page.getByRole("menuitem", { name: "关闭全部终端" }).click();
    await sleep(500);
    const expandPanel = page.getByRole("button", { name: "展开 Agent 面板" });
    if (await expandPanel.isVisible().catch(() => false)) {
      await expandPanel.click();
      await sleep(700);
    }
    await page.getByRole("button", { name: "新标签", exact: true }).click();
    await page.getByRole("menuitem", { name: "终端", exact: true }).click();
    await page.locator(".xterm").first().waitFor({ timeout: 8_000 });
    assert((await page.locator(".xterm").count()) >= 1, "面板终端未出现");
    await page.getByRole("button", { name: "左右分屏" }).click();
    await sleep(700);
    assert((await page.locator(".xterm").count()) >= 2, "面板左右分屏失败");
    await page.getByRole("button", { name: "上下分屏" }).click();
    await sleep(700);
    assert((await page.locator(".xterm").count()) >= 3, "面板上下分屏失败");
    await page.getByRole("button", { name: "终端配色" }).click();
    await page.getByText("浅色", { exact: true }).click();
    await sleep(300);
    const lightBg = await page.evaluate(() =>
      document.documentElement.style.getPropertyValue("--terminal-bg"),
    );
    assert(lightBg.trim() === "#ffffff", `light bg expected #ffffff, got ${lightBg}`);

    // 6. 添加弹窗 UI
    await page.locator('[data-slot="terminal-command-menu"]').click();
    await page.getByRole("menuitem", { name: "添加快捷命令" }).click();
    await page.locator('input[placeholder*="启动开发服务"]').fill(name + " UI");
    await page.locator('textarea[placeholder*="npm run dev"]').fill("printf KOVA_E2E_UI");
    await page.getByRole("button", { name: "保存快捷命令", exact: true }).click();
    await sleep(800);
    const list2 = await invoke(page, "terminal_actions_list");
    assert(
      list2.value.actions.some((a) => a.name === name + " UI"),
      "UI 保存后 DB 没有新增",
    );

    // 清理
    for (const action of list2.value.actions.filter((a) =>
      a.name.startsWith("E2E 快捷命令"),
    )) {
      const del = await invoke(page, "terminal_actions_delete", { id: action.id });
      assert(del?.ok === true, `delete failed: ${JSON.stringify(del)}`);
    }
    const list3 = await invoke(page, "terminal_actions_list");
    assert(
      !list3.value.actions.some((a) => a.name.startsWith("E2E 快捷命令")),
      "测试快捷命令未清理",
    );

    assert(errors.length === 0, `renderer errors: ${errors.join(" | ")}`);
    console.log("[e2e] PASS");
  } finally {
    await app?.close().catch(() => {});
    if (!keep) rmSync(dataDir, { recursive: true, force: true });
    stopDevServer();
  }
}

main().catch((err) => {
  console.error("[e2e] FAIL:", err);
  process.exitCode = 1;
});

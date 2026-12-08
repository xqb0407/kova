#!/usr/bin/env node
/**
 * 右侧面板「文件树」交互 e2e（隔离数据目录 + 真实渲染层）：
 *   node apps/electron/scripts/e2e-panel-file-tree.mjs
 *   或 bun run --filter kova-electron-main e2e:panel-file-tree
 *
 * 覆盖本次交互调整：
 *  1. 单击文件只选中，不切走「文件树」标签、不打开文件标签；
 *  2. Shift 多选只改选区，不打开文件；
 *  3. 选中文件夹后点右上角「+」→ 新建文件落在该文件夹；
 *  4. 选中文件后点「+」→ 新建文件落在它所在目录；
 *  5. 无选中时点「+」→ 新建落在树根；
 *  6. 双击文件才打开预览标签。
 *
 * 不依赖真实模型；隔离性同 e2e-code-comments（mkdtemp 的 KOVA_DATA_DIR）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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

let dataDir = "";
let shotsDir = "";
let taskRoot = "";
let app = null;
let page = null;
let shotIndex = 0;

async function shot(name) {
  shotIndex += 1;
  await page.screenshot({
    path: join(shotsDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`),
  });
}

async function openPanelFileTree() {
  // 空会话里 Base 的 panelGate 会按住 agent-panel:open；走顶栏展开按钮
  const expand = page
    .getByRole("button", { name: "展开 Agent 面板", exact: true })
    .first();
  if (await expand.isVisible().catch(() => false)) {
    await expand.click();
  } else {
    await page.evaluate(() => window.dispatchEvent(new Event("agent-panel:open")));
  }
  await sleep(800);
  const tab = page.getByText("文件树", { exact: true }).first();
  if (await tab.isVisible().catch(() => false)) {
    await tab.click();
    return;
  }
  const card = page.getByRole("button", { name: /文件树/ }).first();
  await card.waitFor({ timeout: 10_000 });
  await card.click();
}

function treeLocator() {
  return page.locator('[role="tree"][aria-label="工作区文件"]');
}

/** 新建文件会打开预览标签、把「文件树」标签顶掉；断言树内容前切回来 */
async function focusTreeTab() {
  const tab = page.getByText("文件树", { exact: true }).first();
  if (await tab.isVisible().catch(() => false)) {
    await tab.click();
    await sleep(250);
  }
  await treeLocator().waitFor({ timeout: 10_000 });
}

function rowLocator(name) {
  return treeLocator()
    .locator('[role="treeitem"]')
    .filter({ hasText: name })
    .first();
}

async function selectedNames() {
  const texts = await treeLocator()
    .locator('[role="treeitem"][aria-selected="true"]')
    .allInnerTexts();
  return texts.map((text) => text.trim());
}

async function waitForSelected(expected, timeout = 6_000) {
  const started = Date.now();
  let latest = [];
  while (Date.now() - started < timeout) {
    latest = await selectedNames();
    if (expected.every((name) => latest.some((text) => text.includes(name)))) {
      return latest;
    }
    await sleep(100);
  }
  throw new Error(
    `selection did not reach [${expected.join(", ")}]; got [${latest.join(", ")}]`,
  );
}

async function waitForCleared(timeout = 5_000) {
  const started = Date.now();
  let latest = [];
  while (Date.now() - started < timeout) {
    latest = await selectedNames();
    if (latest.length === 0) return;
    await sleep(100);
  }
  throw new Error(`selection not cleared: [${latest.join(", ")}]`);
}

/** 递归找唯一名字的文件/目录（面板根可能是 task-workspace 或其会话子目录） */
function findPath(root, name) {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.name === name) return path;
      if (entry.isDirectory()) stack.push(path);
    }
  }
  return null;
}

async function waitForPath(root, name, timeout = 8_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const hit = findPath(root, name);
    if (hit) return hit;
    await sleep(120);
  }
  throw new Error(`path not found under ${root}: ${name}`);
}

function seedInto(dir) {
  mkdirSync(join(dir, "folder-a"), { recursive: true });
  writeFileSync(join(dir, "alpha.ts"), "export const alpha = 1;\n");
  writeFileSync(join(dir, "beta.ts"), "export const beta = 1;\n");
  writeFileSync(join(dir, "folder-a", "inside.ts"), "export const inside = 1;\n");
}

async function openCreateMenu() {
  const trigger = page.getByRole("button", { name: "新建", exact: true }).first();
  await trigger.waitFor({ timeout: 5_000 });
  await trigger.click();
}

async function createViaMenu(kind, name) {
  await openCreateMenu();
  await page
    .getByRole("menuitem", {
      name: kind === "file" ? "新建文件" : "新建文件夹",
      exact: true,
    })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor({ timeout: 5_000 });
  const text = await dialog.innerText();
  await dialog.locator("input").fill(name);
  await dialog.getByRole("button", { name: "确定", exact: true }).click();
  await dialog.waitFor({ state: "detached", timeout: 5_000 });
  return text;
}

async function main() {
  checkPrereqs();
  await ensureDevServer();
  ensureElectronMain();

  dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-panel-tree-data-"));
  shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  taskRoot = join(dataDir, "task-workspace");
  console.log(`[e2e] data: ${dataDir}`);

  ({ app, page } = await launch(dataDir));

  // 面板根 = task-workspace（空草稿）；若启动时已生成会话子目录，也一并播种。
  // 先收集现有子目录再 seed，避免把 seedInto 自己建出的 folder-a 当成会话目录。
  mkdirSync(taskRoot, { recursive: true });
  const existingDirs = readdirSync(taskRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => join(taskRoot, entry.name));
  seedInto(taskRoot);
  for (const dir of existingDirs) seedInto(dir);

  await openPanelFileTree();
  await treeLocator().waitFor({ timeout: 25_000 });
  await rowLocator("alpha.ts").waitFor({ timeout: 15_000 });
  await shot("initial");
  console.log("[e2e] panel tree ready");

  // 1) 单击只选中，不打开文件标签
  await rowLocator("alpha.ts").click();
  await waitForSelected(["alpha.ts"]);
  assert(
    (await page.locator('[title="alpha.ts"]').count()) === 0,
    "single click should not open a file tab",
  );
  await shot("single-click-select");
  console.log("[e2e] single click selects only OK");

  // 2) Shift 多选只改选区
  await rowLocator("beta.ts").click({ modifiers: ["Shift"] });
  await waitForSelected(["alpha.ts", "beta.ts"]);
  assert(
    (await page.locator('[title="beta.ts"]').count()) === 0,
    "shift click should not open a file tab",
  );
  await shot("shift-multi-select");
  console.log("[e2e] shift multi-select OK");

  // 3) 选中文件夹 → + 新建文件落进该文件夹
  await rowLocator("folder-a").click();
  const folderSelection = await waitForSelected(["folder-a"]);
  assert(
    folderSelection.length === 1,
    `folder click should select only folder-a, got [${folderSelection.join(", ")}]`,
  );
  await rowLocator("inside.ts").waitFor({ timeout: 8_000 });
  const folderDialogText = await createViaMenu("file", "created-in-folder.ts");
  assert(
    folderDialogText.includes("folder-a"),
    `new file dialog should target folder-a: ${folderDialogText}`,
  );
  const createdInFolder = await waitForPath(taskRoot, "created-in-folder.ts");
  assert(
    basename(dirname(createdInFolder)) === "folder-a",
    `file should land in folder-a, got ${createdInFolder}`,
  );
  await focusTreeTab();
  // 切标签会让 FileExplorer 重挂载；展开态若没恢复，先展开再断言
  if ((await rowLocator("folder-a").getAttribute("aria-expanded")) !== "true") {
    await rowLocator("folder-a").click();
    await sleep(300);
  }
  await rowLocator("created-in-folder.ts").waitFor({ timeout: 8_000 });
  await shot("create-in-folder");
  console.log("[e2e] + targets selected folder OK");

  // 4) 选中文件 → + 新建文件落在它所在目录
  await rowLocator("alpha.ts").click();
  await waitForSelected(["alpha.ts"]);
  const fileDialogText = await createViaMenu("file", "created-next-to-alpha.ts");
  assert(
    fileDialogText.includes("根目录"),
    `new file beside alpha should target its parent (root): ${fileDialogText}`,
  );
  const createdNext = await waitForPath(taskRoot, "created-next-to-alpha.ts");
  assert(
    existsSync(join(dirname(createdNext), "alpha.ts")),
    `file should land beside alpha.ts, got ${createdNext}`,
  );
  await focusTreeTab();
  console.log("[e2e] + targets selected file's parent OK");

  // 5) 无选中 → + 新建文件夹落在树根
  await rowLocator("alpha.ts").focus();
  await page.keyboard.press("Escape");
  await waitForCleared();
  const rootDialogText = await createViaMenu("folder", "created-root-folder");
  assert(
    rootDialogText.includes("根目录"),
    `new folder with no selection should target the tree root: ${rootDialogText}`,
  );
  const createdRoot = await waitForPath(taskRoot, "created-root-folder");
  assert(
    statSync(createdRoot).isDirectory() &&
      existsSync(join(dirname(createdRoot), "alpha.ts")),
    `folder should land at the tree root, got ${createdRoot}`,
  );
  await focusTreeTab();
  console.log("[e2e] + targets tree root with no selection OK");

  // 6) 双击才打开预览标签
  await rowLocator("alpha.ts").dblclick();
  await page.locator('[title="alpha.ts"]').first().waitFor({ timeout: 8_000 });
  await shot("double-click-open");
  console.log("[e2e] double click opens preview OK");

  console.log(
    JSON.stringify({ taskRoot, screenshots: shotsDir }, null, 2),
  );
}

try {
  await main();
  console.log("[e2e] PASS");
} catch (error) {
  console.error("[e2e] FAIL:", error);
  if (page) await shot("failure").catch(() => {});
  process.exitCode = 1;
} finally {
  try {
    await app?.close();
  } catch {
    /* 已退出 */
  }
  stopDevServer();
  if (!keep && dataDir) {
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* 清扫失败非致命 */
    }
  }
}

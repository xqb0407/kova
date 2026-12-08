#!/usr/bin/env node
/**
 * 存储清理 e2e（隔离数据目录 + 隔离 HOME + 真实渲染层 + 真实 Electron 主进程）：
 *   bun apps/electron/scripts/e2e-storage.mjs
 *   或 bun run --filter kova-electron-main e2e:storage
 *
 * 用 Bun 跑：node:sqlite 在旧版 Node 需要实验开关，Bun 自带可用的实现。
 *
 * 隔离性：
 * - KOVA_DATA_DIR = 临时目录；HOME/USERPROFILE 也指向临时目录，确保
 *   ~/.kova/checkpoints、mcp-cache 等共享路径不会被测试误删；
 * - 渲染层优先复用已在跑的 next dev，没有则自动拉起一个，结束后只杀自己拉起的；
 * - 失败时保留数据目录与截图，成功时清理（KEEP=1 强制保留）。
 *
 * 覆盖：
 *  1. 设置 →「备份与存储」→「存储空间」可打开（页内 tab，不再单独占菜单）
 *  2. 首轮扫描后类目/体积/合并入口正常
 *  3. 日志：默认 7 天，旧日期目录删除
 *  4. 调用轨迹：默认 30 天，旧文件删除、新文件保留
 *  5. 附件中转：1 小时保护窗口，旧文件删、新文件留
 *  6. 插件源缓存：默认 30 天，旧 source 删、新 source 留
 *  7. 检查点：默认 30 天只删旧；「全部」24 小时保护窗口；共享目录只删孤儿
 *  8. 崩溃报告 / 数据库旧备份 / 渲染缓存：全量清理
 *  9. 会话清理：种子一个已归档会话，确认框数量/估算，删除后 DB 行、
 *     转录、轨迹、产物目录全部消失；再次打开显示 0 条空态
 * 10. 资源管理器（macOS）：存储页能看到同一批类目
 *
 * 前置：依赖已安装（playwright-core / electron）、bun 在 PATH（或 BUN_BIN）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
const devUrl = process.env.KOVA_DEV_URL ?? "http://localhost:3000";
const keep = process.env.KEEP === "1";
const isMac = process.platform === "darwin";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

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
      execFileSync("taskkill", ["/T", "/F", "/PID", String(nextProc.pid)], { stdio: "ignore" });
    } else {
      process.kill(-nextProc.pid, "SIGTERM");
    }
  } catch {
    /* 已退出 */
  }
  nextProc = null;
}

/** 总是重建主进程：e2e 必须测当前源码，不能命中过期 dist */
function buildElectronMain() {
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

function checkPrereqs() {
  if (!existsSync(electronPath)) throw new Error(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) {
    throw new Error("bun not found as an absolute path (set BUN_BIN)");
  }
  try {
    execFileSync(bunBin, ["--version"], { stdio: "ignore" });
  } catch {
    throw new Error(`bun is not executable: ${bunBin}`);
  }
}

function writeFileAt(path, body, mtimeMs = Date.now()) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  const secs = mtimeMs / 1000;
  utimesSync(path, secs, secs);
}

function dirAt(path, mtimeMs) {
  mkdirSync(path, { recursive: true });
  const secs = mtimeMs / 1000;
  utimesSync(path, secs, secs);
}

function launch(dataDir, homeDir) {
  return _electron.launch({
    executablePath: electronPath,
    // 唯一标记：launch 超时/崩溃时按它兜底清理残留 Electron（POSIX）
    args: [".", "--dev", `--kova-e2e=${dataDir}`],
    cwd: electronDir,
    env: {
      ...process.env,
      KOVA_DATA_DIR: dataDir,
      // 桌面启动即整文件重建 ~/.kova/credentials.json（用户级导出）：E2E 必须指到
      // 沙箱里，否则会把开发机真实的共享凭据镜像覆盖成测试数据
      KOVA_CREDENTIALS_FILE: join(dataDir, "shared-credentials.json"),
      KOVA_RUN_LEASE_DIR: join(dataDir, "run-leases"),
      // 隔离 ~/.kova：存储页会清理共享检查点/MCP 缓存，绝不能用真实 HOME
      HOME: homeDir,
      USERPROFILE: homeDir,
      KOVA_WORKER_BIN: bunBin,
      KOVA_WORKER_ARGS: JSON.stringify(["src/index.ts"]),
      KOVA_WORKER_CWD: sidecarDir,
      KOVA_DEV_URL: devUrl,
      // 无头 e2e 不碰系统钥匙串：macOS 的 Keychain 授权框会阻塞主进程
      KOVA_SECRET_BACKEND: "file",
    },
    timeout: 60_000,
  });
}

async function openApp(dataDir, homeDir, shotsDir, shotPrefix = "") {
  const app = await launch(dataDir, homeDir);
  const page = await app.firstWindow({ timeout: 60_000 });
  page.on("console", (m) => {
    if (m.type() === "error") console.error(`${shotPrefix}[renderer:error] ${m.text()}`);
  });
  page.on("pageerror", (e) => {
    console.error(`${shotPrefix}[renderer:pageerror] ${String(e)}`);
    pageErrors.push(String(e));
  });
  await page.waitForLoadState("domcontentloaded");
  await sleep(1800);
  // 隔离 userData 的 localStorage 为空：跳过首次引导并固定中文（用例按中文定位）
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

  // 新数据目录首启可能弹更新日志；有则关掉
  try {
    await page.getByRole("button", { name: "知道了", exact: true }).click({ timeout: 1500 });
    await sleep(400);
  } catch {
    /* 未弹 */
  }
  return { app, page };
}

let pageErrors = [];
let dataDir = "";
let homeDir = "";
let shotsDir = "";
let app = null;
let shotIndex = 0;

async function shot(page, name) {
  shotIndex += 1;
  await page.screenshot({
    path: join(shotsDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`),
  });
}

async function closeApp(a) {
  // app.close() 没有内建超时：quit 钩子被 sidecar/PTY 拖住时会让整个 e2e 永久挂住
  await Promise.race([
    a.close(),
    sleep(15_000).then(() => {
      throw new Error("app.close timeout");
    }),
  ]);
}

/** 第一次启动只为了初始化 state.db；随后用 node:sqlite 种一条已归档会话 */
async function initDataDir() {
  const first = await openApp(dataDir, homeDir, shotsDir, "[init] ");
  await closeApp(first.app);
  await sleep(800);

  const now = new Date().toISOString();
  const db = new DatabaseSync(join(dataDir, "state.db"));
  try {
    db.prepare(
      `INSERT OR REPLACE INTO sessions
        (id, title, first_message, cwd, archived, archived_at, created_at, updated_at, message_count, kind, parent_session)
       VALUES (?1, ?2, ?3, '', 1, ?4, ?5, ?5, 1, '', '')`,
    ).run("e2e-archived", "E2E 归档会话", "E2E archived session", now, now);
  } finally {
    db.close();
  }
  writeFileAt(
    join(dataDir, "sessions", "e2e-archived.jsonl"),
    JSON.stringify({
      type: "header",
      schema: 1,
      id: "e2e-archived",
      cwd: "",
      created_at: now,
    }) +
      "\n" +
      JSON.stringify({ type: "session_info", name: "E2E 归档会话", timestamp: now }) +
      "\n" +
      JSON.stringify({
        type: "message",
        seq: 0,
        ui: null,
        agent: {
          role: "user",
          content: [{ type: "text", text: "E2E archived session" }],
          timestamp: 0,
        },
      }) +
      "\n",
  );
  writeFileAt(join(dataDir, "sessions", "traces", "e2e-archived.jsonl"), "{}\n");
  writeFileAt(join(dataDir, "sessions", "artifacts", "e2e-archived", "output.txt"), "artifact\n");
  writeFileAt(join(dataDir, "task-workspace", "e2e-archived", "output.txt"), "artifact\n");
}

/** 存储类目夹具：在应用启动后写，避免被启动期清理/日志轮转提前删掉 */
function seedStorage() {
  const now = Date.now();
  const old40d = now - 40 * DAY;

  // 附件：2 小时前 vs 刚写入（清理保留最近 1 小时）
  writeFileAt(join(dataDir, "attachments", "e2e", "old.bin"), "old attachment", now - 2 * HOUR);
  writeFileAt(join(dataDir, "attachments", "e2e", "fresh.bin"), "fresh attachment", now);

  // 轨迹：40 天前 vs 刚写入
  writeFileAt(join(dataDir, "sessions", "traces", "old-trace.jsonl"), "{}\n", old40d);
  writeFileAt(join(dataDir, "sessions", "traces", "fresh-trace.jsonl"), "{}\n", now);

  // 插件源缓存：40 天前 vs 刚写入（清理按目录 mtime 判断，必须把目录也做旧）
  const oldSource = join(dataDir, "plugins", "sources", "old-source");
  writeFileAt(join(oldSource, "f"), "old source", old40d);
  utimesSync(oldSource, old40d / 1000, old40d / 1000);
  writeFileAt(join(dataDir, "plugins", "sources", "fresh-source", "f"), "fresh source", now);

  // 检查点影子仓库：40 天 / 30 小时 / 2 小时
  for (const [name, age] of [
    ["shadow-40d", 40 * DAY],
    ["shadow-30h", 30 * HOUR],
    ["shadow-2h", 2 * HOUR],
  ]) {
    const dir = join(dataDir, "checkpoints", name);
    dirAt(dir, now - age);
    writeFileAt(join(dir, "HEAD"), name, now - age);
    utimesSync(dir, (now - age) / 1000, (now - age) / 1000);
  }

  // 共享检查点（临时 HOME 下的 ~/.kova/checkpoints）：全部是孤儿（DB 里没有这些 id）
  for (const [name, age] of [
    ["orphan-40d", 40 * DAY],
    ["orphan-30h", 30 * HOUR],
    ["orphan-2h", 2 * HOUR],
  ]) {
    const dir = join(homeDir, ".kova", "checkpoints", name);
    dirAt(dir, now - age);
    writeFileAt(join(dir, "manifest.json"), name, now - age);
    utimesSync(dir, (now - age) / 1000, (now - age) / 1000);
  }

  // 崩溃报告 / 数据库旧备份 / 渲染缓存
  writeFileAt(join(dataDir, "Crashpad", "e2e.dmp"), "dump", now);
  writeFileAt(join(dataDir, "state.db.bak-e2e"), "backup", now);
  writeFileAt(join(dataDir, "state.db.pre-e2e"), "pre", now);
  writeFileAt(join(dataDir, "Cache", "e2e-cache.bin"), "cache", now);

  // MCP 缓存/审计（只验证类目与体积，不执行清理，避免 sidecar 重写造成抖动）
  writeFileAt(join(homeDir, ".kova", "mcp-cache.json"), "{}", now);
  writeFileAt(join(homeDir, ".kova", "mcp-audit.jsonl"), "{}\n", now);

  // 日志：应用启动后再种一个 8 天前的日期目录（initLogging 启动时会清超期目录）
  const oldDay = new Date(now - 8 * DAY).toISOString().slice(0, 10);
  writeFileAt(join(dataDir, "logs", oldDay, "app.log"), "old log\n", now - 8 * DAY);
}

async function openStorage(page) {
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent("kova:open-settings-section", { detail: "storage" })),
  );
  await page.getByText("以上类目合计", { exact: true }).waitFor({ timeout: 20_000 });
  await page.locator('[data-setting-label="附件中转"]').waitFor({ timeout: 30_000 });
  // 等首轮扫描结束（进度文案消失）
  await page
    .getByText(/统计中 \d+\/\d+/)
    .first()
    .waitFor({ state: "hidden", timeout: 30_000 })
    .catch(() => {});
  await sleep(500);
}

async function cleanRow(page, label) {
  await page.getByRole("button", { name: `清理 ${label}`, exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.waitFor({ timeout: 10_000 });
  await dialog.getByRole("button", { name: "清理", exact: true }).click();
  await dialog.waitFor({ state: "hidden", timeout: 30_000 });
  await sleep(1200);
}

async function cleanRowAll(page, label) {
  await page.getByRole("button", { name: `清理 ${label}`, exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.waitFor({ timeout: 10_000 });
  await dialog.getByText("全部", { exact: true }).click();
  await sleep(250);
  await dialog.getByRole("button", { name: "清理", exact: true }).click();
  await dialog.waitFor({ state: "hidden", timeout: 30_000 });
  await sleep(1200);
}

async function run() {
  checkPrereqs();
  await ensureDevServer();
  buildElectronMain();

  dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-storage-data-"));
  homeDir = mkdtempSync(join(tmpdir(), "kova-e2e-storage-home-"));
  shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-storage-shots-"));
  console.log(`[e2e] data: ${dataDir}`);
  console.log(`[e2e] home: ${homeDir}`);
  console.log(`[e2e] shots: ${shotsDir}`);

  await initDataDir();
  pageErrors = [];

  const opened = await openApp(dataDir, homeDir, shotsDir);
  app = opened.app;
  const page = opened.page;

  seedStorage();
  await openStorage(page);
  await shot(page, "storage");

  // 1) 合并入口 + 类目
  const tabs = await page.getByRole("tab").allInnerTexts();
  assert(tabs.includes("备份") && tabs.includes("存储空间"), `备份/存储空间 tab 缺失: ${tabs.join(",")}`);
  const storageTab = page.getByRole("tab", { name: "存储空间", exact: true });
  assert((await storageTab.getAttribute("aria-selected")) === "true", "存储空间 tab 未选中");
  for (const label of ["渲染缓存", "附件中转", "Git 检查点", "MCP 缓存与审计"]) {
    assert(
      (await page.locator(`[data-setting-label="${label}"]`).count()) === 1,
      `类目缺失: ${label}`,
    );
  }

  // 2) 附件：旧删、新留
  await cleanRow(page, "附件中转");
  assert(!existsSync(join(dataDir, "attachments", "e2e", "old.bin")), "旧附件未被删除");
  assert(existsSync(join(dataDir, "attachments", "e2e", "fresh.bin")), "新附件被误删");

  // 3) 日志：8 天前目录删除
  const oldDay = new Date(Date.now() - 8 * DAY).toISOString().slice(0, 10);
  await cleanRow(page, "磁盘日志");
  assert(!existsSync(join(dataDir, "logs", oldDay)), "旧日志目录未被删除");

  // 4) 轨迹：40 天前删除、新轨迹保留
  await cleanRow(page, "调用轨迹");
  assert(!existsSync(join(dataDir, "sessions", "traces", "old-trace.jsonl")), "旧轨迹未被删除");
  assert(existsSync(join(dataDir, "sessions", "traces", "fresh-trace.jsonl")), "新轨迹被误删");

  // 5) 插件源：旧 source 删除、新 source 保留
  await cleanRow(page, "插件源缓存");
  assert(!existsSync(join(dataDir, "plugins", "sources", "old-source")), "旧 source 未被删除");
  assert(existsSync(join(dataDir, "plugins", "sources", "fresh-source")), "新 source 被误删");

  // 6) 检查点：默认 30 天 → 只删 40 天；「全部」→ 24 小时保护窗口
  await cleanRow(page, "Git 检查点");
  assert(!existsSync(join(dataDir, "checkpoints", "shadow-40d")), "40 天检查点未被删除");
  assert(existsSync(join(dataDir, "checkpoints", "shadow-30h")), "30 小时检查点被默认清理误删");
  assert(!existsSync(join(homeDir, ".kova", "checkpoints", "orphan-40d")), "共享孤儿检查点未被删除");
  assert(existsSync(join(homeDir, ".kova", "checkpoints", "orphan-30h")), "共享 30 小时检查点被默认清理误删");

  await cleanRowAll(page, "Git 检查点");
  assert(!existsSync(join(dataDir, "checkpoints", "shadow-30h")), "「全部」未删除 30 小时检查点");
  assert(existsSync(join(dataDir, "checkpoints", "shadow-2h")), "「全部」误删 2 小时检查点");
  assert(
    !existsSync(join(homeDir, ".kova", "checkpoints", "orphan-30h")),
    "「全部」未删除共享 30 小时孤儿检查点",
  );
  assert(
    existsSync(join(homeDir, ".kova", "checkpoints", "orphan-2h")),
    "「全部」误删共享 2 小时孤儿检查点",
  );

  // 7) 崩溃报告 / 数据库旧备份 / 渲染缓存
  await cleanRow(page, "崩溃报告");
  assert(!existsSync(join(dataDir, "Crashpad", "e2e.dmp")), "崩溃转储未被删除");
  await cleanRow(page, "数据库旧备份");
  assert(!existsSync(join(dataDir, "state.db.bak-e2e")), "数据库 bak 备份未被删除");
  assert(!existsSync(join(dataDir, "state.db.pre-e2e")), "数据库 pre 备份未被删除");
  assert(existsSync(join(dataDir, "state.db")), "state.db 本体被误删");
  assert(existsSync(join(dataDir, "Cache", "e2e-cache.bin")), "渲染缓存夹具未写入");
  await cleanRow(page, "渲染缓存");
  assert(!existsSync(join(dataDir, "Cache", "e2e-cache.bin")), "渲染缓存文件未被删除");

  // 8) 会话清理：默认已归档 → 1 条；删除后级联清转录/轨迹/产物
  await page.getByRole("button", { name: "清理旧会话…", exact: true }).click();
  let dialog = page.getByRole("alertdialog");
  await dialog.waitFor({ timeout: 10_000 });
  await dialog.getByText("符合条件的会话：1 个").waitFor({ timeout: 15_000 });
  const sessionDialogText = await dialog.innerText();
  assert(sessionDialogText.includes("符合条件的会话：1 个"), `会话数量不对: ${sessionDialogText}`);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});

  await page.getByRole("button", { name: "清理旧会话…", exact: true }).click();
  dialog = page.getByRole("alertdialog");
  await dialog.waitFor({ timeout: 10_000 });
  await dialog.getByRole("button", { name: /删除 1 个会话/ }).click();
  await dialog.waitFor({ state: "hidden", timeout: 30_000 });
  await sleep(2500);
  assert(!existsSync(join(dataDir, "sessions", "e2e-archived.jsonl")), "会话转录未删除");
  assert(!existsSync(join(dataDir, "sessions", "traces", "e2e-archived.jsonl")), "会话轨迹未删除");
  assert(!existsSync(join(dataDir, "sessions", "artifacts", "e2e-archived")), "会话工具输出未删除");
  assert(!existsSync(join(dataDir, "task-workspace", "e2e-archived")), "会话任务产物未删除");

  await page.getByRole("button", { name: "清理旧会话…", exact: true }).click();
  dialog = page.getByRole("alertdialog");
  await dialog.waitFor({ timeout: 10_000 });
  assert((await dialog.innerText()).includes("没有符合条件的会话"), "删除后会话空态缺失");
  await shot(page, "session-empty");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});

  // 9) 资源管理器：同一批类目（macOS 才有原生菜单入口）
  if (isMac) {
    const windowPromise = app.waitForEvent("window", { timeout: 30_000 });
    await app.evaluate(({ Menu }) => {
      Menu.getApplicationMenu()?.getMenuItemById("resource-manager")?.click();
    });
    const resource = await windowPromise;
    await resource.waitForLoadState("domcontentloaded");
    await resource.getByText("存储", { exact: true }).first().click();
    await resource.getByText("渲染缓存", { exact: true }).first().waitFor({ timeout: 30_000 });
    const body = await resource.locator("body").innerText();
    for (const label of ["渲染缓存", "附件中转", "Git 检查点", "会话状态文件"]) {
      assert(body.includes(label), `资源管理器缺少类目: ${label}`);
    }
    await resource.screenshot({ path: join(shotsDir, "resource-manager.png") });
  }

  assert(pageErrors.length === 0, `渲染层异常: ${pageErrors.join(" | ")}`);

  // 10) 关掉应用后确认 DB 行也删了（会话删除走 sidecar 级联）
  await closeApp(app);
  app = null;
  await sleep(600);
  let sessionRows = -1;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      const db = new DatabaseSync(join(dataDir, "state.db"));
      try {
        const row = db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id = 'e2e-archived'").get();
        sessionRows = Number(row.n);
      } finally {
        db.close();
      }
      break;
    } catch (e) {
      // 应用刚退出时 WAL/文件句柄可能还在收尾：短重试，别把偶发竞态变成红
      if (attempt === 9) throw e;
      await sleep(500);
    }
  }
  assert(sessionRows === 0, "会话 DB 行未删除");
  console.log("[e2e] storage e2e passed");
}

let failed = false;
try {
  await run();
} catch (err) {
  failed = true;
  console.error("[e2e] FAILED:", err);
} finally {
  if (app) {
    try {
      await closeApp(app);
    } catch {
      /* 已退出/超时 */
    }
  }
  // launch 超时时 Playwright 不会交出 app 句柄：按唯一参数兜底杀掉残留进程
  if (failed && dataDir && process.platform !== "win32") {
    try {
      execFileSync("pkill", ["-f", dataDir], { stdio: "ignore" });
    } catch {
      /* 无匹配 */
    }
  }
  stopDevServer();
  if (keep || failed) {
    console.log(`[e2e] kept data: ${dataDir}`);
    console.log(`[e2e] kept home: ${homeDir}`);
    console.log(`[e2e] kept shots: ${shotsDir}`);
  } else {
    for (const dir of [dataDir, homeDir, shotsDir]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
  if (failed) process.exitCode = 1;
}

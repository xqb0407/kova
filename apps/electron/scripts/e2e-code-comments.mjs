#!/usr/bin/env node
/**
 * 代码评论 UI e2e（隔离数据目录 + 真实 Electron 渲染层）：
 *   node apps/electron/scripts/e2e-code-comments.mjs
 *   或 bun run --filter kova-electron-main e2e:code-comments
 *
 * 覆盖（不依赖模型/额度，只走到发送前的草稿态）：
 *  1. 新会话任务目录出现后写入一个文件；
 *  2. 右侧面板「文件树」打开该文件；
 *  3. 行号槽 + 添加评论 → 行下出现评论卡片；
 *  4. 输入框出现同一条 `:comment[...]` 芯片（草稿态双向一致）。
 *
 * 发送后的持久化链路由以下测试覆盖，不在这里依赖真实模型：
 *  - sidecar 协议 e2e：test/e2e/code-review-comment.e2e.test.ts；
 *  - 投影/历史合并单测：lib/pi/.../messageProjection.test.ts、lib/composer/*.test.ts。
 *
 * 隔离性同 e2e-file-tree：mkdtemp 的 KOVA_DATA_DIR；优先复用已跑的 next dev。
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

let dataDir = "";
let shotsDir = "";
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
  // （它内部会置 panelRequestedEmpty 旁路）。已有内容时按钮不存在，退回事件。
  const expand = page
    .getByRole("button", { name: "展开 Agent 面板", exact: true })
    .first();
  if (await expand.isVisible().catch(() => false)) {
    await expand.click();
  } else {
    await page.evaluate(() => window.dispatchEvent(new Event("agent-panel:open")));
  }
  await sleep(800);
  // 已有「文件树」标签就直接点；空面板点卡片
  const tab = page.getByText("文件树", { exact: true }).first();
  if (await tab.isVisible().catch(() => false)) {
    await tab.click();
    return;
  }
  const card = page.getByRole("button", { name: /文件树/ }).first();
  await card.waitFor({ timeout: 10_000 });
  await card.click();
}

async function refreshTree() {
  // 空目录时没有 role=tree（渲染的是空态），右键落在整个投放区上
  const surface = page.locator('[data-file-dropzone="true"]').first();
  await surface.waitFor({ timeout: 10_000 });
  const box = await surface.boundingBox();
  assert(box, "file tree surface has no bounding box");
  await page.mouse.click(box.x + box.width / 2, box.y + Math.min(40, box.height / 2), {
    button: "right",
  });
  const refresh = page.getByText("刷新", { exact: true }).first();
  await refresh.waitFor({ timeout: 5_000 });
  await refresh.click();
  await sleep(800);
}

async function main() {
  checkPrereqs();
  await ensureDevServer();
  ensureElectronMain();

  dataDir = mkdtempSync(join(tmpdir(), "kova-code-comments-e2e-"));
  shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });

  ({ app, page } = await launch(dataDir));

  // 草稿线程没有 session：面板根落在任务工作区根（usePanelCwd 兜底）。
  // 文件必须在打开文件树前落盘，否则空态/缓存会先看到空目录。
  const taskRoot = join(dataDir, "task-workspace");
  mkdirSync(taskRoot, { recursive: true });
  const filePath = join(taskRoot, "comment-e2e.ts");
  writeFileSync(
    filePath,
    ["export const a = 1;", "export const b = 2;", "export const c = 3;"].join("\n"),
  );

  await openPanelFileTree();
  const fileRow = page.getByText("comment-e2e.ts", { exact: true }).first();
  try {
    await fileRow.waitFor({ timeout: 6_000 });
  } catch {
    // 会话子目录已经建出来时，根可能不是 task-workspace 本身：补写到子目录再刷
    for (const name of readdirSync(taskRoot)) {
      const dir = join(taskRoot, name);
      if (!statSync(dir).isDirectory()) continue;
      writeFileSync(
        join(dir, "comment-e2e.ts"),
        "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
      );
    }
    await refreshTree();
  }
  await fileRow.waitFor({ timeout: 10_000 });
  // 文件树单击只选中，双击才打开预览（多选交互调整后的语义）
  await fileRow.dblclick();
  await sleep(1200);

  const editor = page.locator(".cm-content").first();
  await editor.waitFor({ timeout: 10_000 });
  console.log(
    "[e2e] comment enabled:",
    await page.locator(".aui-cm-code").first().getAttribute("data-comment-enabled"),
  );
  await shot("file-open");

  // 行号槽 + 只在鼠标悬停那一行渲染：hover 后点唯一的加号
  const lines = page.locator(".cm-line");
  const lineCount = await lines.count();
  assert(lineCount >= 3, `expected >=3 code lines, got ${lineCount}`);
  await lines.nth(2).hover();
  await sleep(200);
  const plus = page.locator(".cm-comment-gutter-plus").first();
  await plus.waitFor({ timeout: 5_000 });
  await plus.click({ force: true });

  const inline = page.locator('[data-slot="inline-code-comment-editor"]');
  await inline.waitFor({ timeout: 5_000 });
  await inline.locator("textarea").fill("E2E 行内评论");
  await shot("inline-editor");
  await inline.getByRole("button", { name: /添加评论/ }).click();

  const card = page.locator('[data-slot="code-comment-card"]').first();
  await card.waitFor({ timeout: 5_000 });
  const cardText = (await card.innerText()).trim();
  assert(cardText.includes("E2E 行内评论"), `card text missing comment: ${cardText}`);
  console.log(
    "[e2e] card style:",
    await card.evaluate((el) => {
      const s = getComputedStyle(el);
      return {
        className: el.className,
        background: s.backgroundColor,
        borderLeftColor: s.borderLeftColor,
        borderLeftWidth: s.borderLeftWidth,
        borderColor: s.borderColor,
      };
    }),
  );

  // 输入框芯片：同一 id 的评论芯片应出现在 composer
  const chip = page.locator('[data-directive-type="comment"]').first();
  await chip.waitFor({ timeout: 5_000 });
  assert(await chip.isVisible(), "comment chip not visible in composer");

  await shot("comment-card-and-chip");
  console.log(
    JSON.stringify(
      {
        taskRoot,
        file: filePath,
        cardText,
        chipText: (await chip.innerText()).trim(),
        screenshots: shotsDir,
      },
      null,
      2,
    ),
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

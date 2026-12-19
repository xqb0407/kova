#!/usr/bin/env node
/**
 * 会话拖拽到项目的 UI 级 E2E（隔离数据目录 + mock 模型 + 真实 Electron + 真实 DOM）：
 *   node apps/electron/scripts/e2e-session-drag.mjs
 *   或 bun run --filter kova-electron-main e2e:session-drag
 *
 * 覆盖（对应 lib/thread-list/session-drop 的纯函数判定之外的交互链路）：
 *  1. 任务区「全局对话」（无 cwd）拖到本地项目组头：悬停高亮 → 确认框 → 移动；
 *  2. 移动后会话进入目标项目组、toast 出现、任务区不再有该行；
 *  3. 拖回自己所属项目：不高亮、松手不弹确认框（same-dir 静默取消）；
 *  4. 项目间拖动（A → B）：确认后换组，A 组内不再显示该会话。
 *
 * 沙箱隔离：脚本自拉起 Electron，必须同时设 KOVA_DATA_DIR 与
 * KOVA_CREDENTIALS_FILE（后者紧跟前者）。桌面实例启动会整文件重建用户级
 * ~/.kova/credentials.json（ACP/standalone 的共享凭据镜像），不隔离会把
 * 开发机真实凭据覆盖成测试数据。
 *
 * 前置：playwright-core、electron、bun；渲染层用专用端口起 next dev
 * （KOVA_DEV_URL 可指向已在跑的实例——Next 不允许同一目录起第二个实例，
 * 本目录已有 `bun run dev` 时必须设它复用）。KEEP=1 保留数据目录。
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
// 专用端口：默认不复用 3000（可能是另一个工作区的 next dev）
const devPort = Number(process.env.KOVA_E2E_PORT ?? 3109);
const devUrl = process.env.KOVA_DEV_URL ?? `http://localhost:${devPort}`;
const keep = process.env.KEEP === "1";

const PROMPT = `E2E 拖拽会话 ${Date.now()}`;
const REPLY = "E2E_DRAG_REPLY";
const TITLE = "E2E拖拽会话";
const PROJECT_A = "E2E 项目 A";
const PROJECT_B = "E2E 项目 B";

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

function fail(message) {
  throw new Error(message);
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/* ------------------------------ dev server ------------------------------ */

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
  let exited = false;
  nextProc = spawn(
    join(repo, "apps/desktop/node_modules/.bin/next"),
    ["dev", "-p", String(devPort)],
    {
      cwd: join(repo, "apps/desktop"),
      stdio: "inherit",
      detached: process.platform !== "win32",
    },
  );
  nextProc.on("exit", () => {
    exited = true;
  });
  for (let i = 0; i < 150; i += 1) {
    if (await reachable()) {
      console.log("[e2e] next dev ready");
      return;
    }
    if (exited) {
      fail(
        `next dev 启动失败（${devUrl}）。Next 不允许同一目录起第二个实例：` +
          "若本工作区已有 dev server，用 KOVA_DEV_URL=http://localhost:3000 复用",
      );
    }
    await sleep(1000);
  }
  fail(`next dev not reachable at ${devUrl} within 150s`);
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
  if (existsSync(join(electronDir, "dist", "main.cjs"))) return;
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

/* ------------------------------- mock 模型 ------------------------------- */

/**
 * 本地 OpenAI 兼容 mock：标题总结请求（system 含「生成简短会话标题」）返回
 * 固定标题，主对话返回固定文本。都走 SSE——标题总结与主对话共用
 * streamSimple 通道，返回非流式会被当成空流。
 */
function startMockProvider() {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "mock-model", object: "model" }],
          }),
        );
        return;
      }
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        /* 非 JSON 请求直接回空 */
      }
      const messages = Array.isArray(body?.messages) ? body.messages : [];
      const systemText = messages
        .filter((m) => m?.role === "system")
        .map((m) => (typeof m.content === "string" ? m.content : ""))
        .join("\n");
      const isTitle = systemText.includes("生成简短会话标题");
      const text = isTitle ? TITLE : REPLY;
      const model = body?.model ?? "mock-model";
      const id = `chatcmpl-${Date.now()}`;
      const chunk = (delta, finish) => ({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      // 标题请求立即回；主对话留一点延迟，保证会话已落盘后再断言侧栏
      setTimeout(
        () => {
          if (res.writableEnded) return;
          res.write(
            `data: ${JSON.stringify(chunk({ role: "assistant", content: text }, null))}\n\n`,
          );
          res.write(`data: ${JSON.stringify(chunk({}, "stop"))}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        },
        isTitle ? 0 : 400,
      );
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      });
    });
  });
}

/* -------------------------------- 启动应用 -------------------------------- */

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
  // 拖拽失败时靠渲染层错误定位（移动链路跨 renderer → main → sidecar）
  page.on("pageerror", (err) => {
    console.log(`[renderer:pageerror] ${err?.stack ?? String(err)}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") console.log(`[renderer:error] ${msg.text()}`);
  });
  await page.waitForLoadState("domcontentloaded");
  await sleep(1800);
  await page.evaluate(() => {
    try {
      localStorage.setItem("onboarding.completed.v1", "1");
      const raw = localStorage.getItem("ui.prefs");
      const prefs = raw ? JSON.parse(raw) : {};
      localStorage.setItem(
        "ui.prefs",
        JSON.stringify({ ...prefs, locale: "zh" }),
      );
    } catch {
      /* 隐私模式 */
    }
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(2500);
  try {
    await page.getByRole("button", { name: "知道了", exact: true }).click({
      timeout: 1200,
    });
    await sleep(400);
  } catch {
    /* 未弹 */
  }
  return { app, page };
}

async function injectMockModel(page, baseUrl) {
  const injected = await page.evaluate(async ({ baseUrl }) => {
    const invoke = window.kovaHost.invoke;
    const call = async (payload) => {
      const res = await invoke("pi_request", { payload, timeoutMs: 30000 });
      if (!res || res.ok !== true) throw new Error(res?.error ?? "invoke failed");
      return JSON.parse(res.value);
    };
    const added = await call({
      type: "add_custom_provider",
      name: "mock",
      baseUrl,
      apiKey: "test-key",
      api: "openai-chat",
      models: [
        {
          id: "mock-model",
          name: "Mock Model",
          contextWindow: 200_000,
          maxTokens: 8_192,
        },
      ],
    });
    const model = await call({
      type: "set_model",
      provider: added.provider,
      modelId: "mock-model",
    });
    return { added, model };
  }, { baseUrl });
  assert(injected?.added?.provider, "mock provider injection failed");
}

/** 建项目实体（孤立于 UI：走 sidecar save_project，projects_changed 广播刷新侧栏） */
async function createProject(page, name, dir) {
  const out = await page.evaluate(
    async ({ name, dir }) => {
      const res = await window.kovaHost.invoke("pi_request", {
        payload: {
          type: "save_project",
          project: {
            name,
            folders: [dir],
            primaryPath: dir,
            showWhenEmpty: true,
          },
        },
        timeoutMs: 30000,
      });
      if (!res || res.ok !== true) throw new Error(res?.error ?? "save_project failed");
      return JSON.parse(res.value);
    },
    { name, dir },
  );
  assert(out?.project?.id, `project create failed: ${JSON.stringify(out)}`);
  // 侧栏组头的 data-project-drop 用项目 primary 路径（主进程可能规范化为
  // realpath，macOS 的 /var → /private/var），以落库值为准做定位
  const folders = Array.isArray(out.project.folders) ? out.project.folders : [];
  const primaryPath =
    folders.find((folder) => folder.isPrimary)?.path ?? folders[0]?.path ?? dir;
  return { project: out.project, primaryPath };
}

function checkPrereqs() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) {
    fail("bun not found as an absolute path (set BUN_BIN); sidecar runs from source");
  }
}

/* -------------------------------- 拖拽与断言 -------------------------------- */

const headerByDir = (page, dir) =>
  page.locator(`[data-project-drop="${dir}"]`);

const rowLocator = (page) =>
  page.locator('[data-slot="aui_thread-list-item"]').first();

/** 按住行、越过阈值、移动到组头中央；返回时光标仍按在组头上 */
async function dragRowTo(page, row, header) {
  await row.scrollIntoViewIfNeeded();
  await header.scrollIntoViewIfNeeded();
  const rowBox = await row.boundingBox();
  const headerBox = await header.boundingBox();
  assert(rowBox && headerBox, "拖拽源或落点不可见");
  const startX = rowBox.x + Math.min(48, rowBox.width / 2);
  const startY = rowBox.y + rowBox.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  // 先小幅移动越过 DRAG_START_PX(6)，再分步滑到组头，触发逐帧 pointermove
  await page.mouse.move(startX + 14, startY + 10, { steps: 4 });
  await page.mouse.move(
    headerBox.x + headerBox.width / 2,
    headerBox.y + headerBox.height / 2,
    { steps: 16 },
  );
  await sleep(250);
}

async function waitRowInGroup(page, dir) {
  await page.waitForFunction(
    (dir) => {
      const header = [...document.querySelectorAll("[data-project-drop]")].find(
        (el) => el.getAttribute("data-project-drop") === dir,
      );
      if (!header) return false;
      const group = header.closest('[data-slot="collapsible"]');
      return Boolean(group?.querySelector('[data-slot="aui_thread-list-item"]'));
    },
    dir,
    { timeout: 12_000 },
  );
}

/** 移动后目标组由 pi:session-moved 自动展开；兜底点一次组头再等 */
async function ensureRowInGroup(page, dir, header) {
  try {
    await waitRowInGroup(page, dir);
  } catch {
    const expanded = await header.getAttribute("aria-expanded");
    if (expanded === "false") {
      await header.click();
      await sleep(500);
    }
    await waitRowInGroup(page, dir);
  }
}

async function confirmMove(page, shotPath) {
  await page
    .getByText("移动会话到项目？", { exact: true })
    .waitFor({ timeout: 6000 });
  if (shotPath) await page.screenshot({ path: shotPath });
  await page.getByRole("button", { name: "移动", exact: true }).click();
  // 成功/失败都以 toast 落地：轮询 role=status/alert，失败时把文案带进断言。
  // 超时给到 40s——piRequest 自身预算是 30s，先让它在界面上真的超时并报错。
  const startedAt = Date.now();
  let text = "";
  while (Date.now() - startedAt < 40_000) {
    text = await page.evaluate(() =>
      [...document.querySelectorAll('[role="status"], [role="alert"]')]
        .map((el) => el.textContent?.trim() ?? "")
        .filter(Boolean)
        .join(" | "),
    );
    if (text.includes("已移动到")) return;
    if (text.includes("移动失败")) break;
    await sleep(200);
  }
  if (shotPath)
    await page.screenshot({ path: shotPath.replace(/\.png$/, "-after.png") });
  fail(`确认移动后未成功：toast=${JSON.stringify(text)}`);
}

const dialogCount = (page) => page.getByText("移动会话到项目？", { exact: true }).count();

async function run() {
  checkPrereqs();
  await ensureDevServer();
  ensureElectronMain();

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-drag-data-"));
  const shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-drag-shots-"));
  const projectDirA = mkdtempSync(join(tmpdir(), "kova-e2e-projA-"));
  const projectDirB = mkdtempSync(join(tmpdir(), "kova-e2e-projB-"));
  // 项目目录存在即可（项目卡不要求 git）
  mkdirSync(join(projectDirA, "src"), { recursive: true });
  mkdirSync(join(projectDirB, "src"), { recursive: true });

  const mock = await startMockProvider();
  console.log(`[e2e] data: ${dataDir}`);
  console.log(`[e2e] shots: ${shotsDir}`);
  console.log(`[e2e] mock: ${mock.baseUrl}`);

  let app = null;
  let ok = false;
  const result = {};

  try {
    ({ app } = await launch(dataDir));
    const page = await app.firstWindow();
    await injectMockModel(page, mock.baseUrl);
    await sleep(600);

    // 首启引导的「请选择模型」：出现过就点掉（不影响后续断言）
    try {
      await page.keyboard.press("Escape");
      await sleep(300);
      await page.getByText("请选择模型", { exact: true }).first().click({
        timeout: 1500,
      });
      await sleep(500);
      await page.getByText("Mock Model", { exact: true }).last().click();
      await sleep(600);
    } catch {
      /* 未弹 */
    }

    // 两个空项目：A 是首个落点，B 用来覆盖「项目间移动」
    const projectA = await createProject(page, PROJECT_A, projectDirA);
    const projectB = await createProject(page, PROJECT_B, projectDirB);
    await page.waitForFunction(
      ({ a, b }) =>
        [a, b].every((dir) =>
          [...document.querySelectorAll("[data-project-drop]")].some(
            (el) => el.getAttribute("data-project-drop") === dir,
          ),
        ),
      { a: projectA.primaryPath, b: projectB.primaryPath },
      { timeout: 15_000 },
    );
    await page.screenshot({ path: join(shotsDir, "projects-created.png") });

    // 任务区全局对话：当前没有工作区，直接发一条消息把会话落盘（status new 不可拖）
    const editor = page.locator('[contenteditable="true"]').first();
    await editor.click();
    await editor.fill(PROMPT);
    await page.keyboard.press("Enter");
    await page.getByText(REPLY, { exact: false }).first().waitFor({ timeout: 20_000 });
    const row = rowLocator(page);
    await row.waitFor({ timeout: 20_000 });
    // 标题总结是异步旁路：等侧栏行稳定（标题请求已回、索引已刷新）
    await sleep(1500);
    await page.screenshot({ path: join(shotsDir, "task-session.png") });

    // 1) 全局对话 → 项目 A
    const headerA = headerByDir(page, projectA.primaryPath);
    await dragRowTo(page, row, headerA);
    const overA = await headerA.getAttribute("data-drag-over");
    assert(overA === "true", `悬停项目 A 未高亮：data-drag-over=${overA}`);
    await page.mouse.up();
    await confirmMove(page, join(shotsDir, "confirm-a.png"));
    await ensureRowInGroup(page, projectA.primaryPath, headerA);
    result.movedToA = true;
    await page.screenshot({ path: join(shotsDir, "moved-to-a.png") });

    // 2) 拖回自己项目：不高亮、松手不弹确认框
    await dragRowTo(page, row, headerA);
    const overSelf = await headerA.getAttribute("data-drag-over");
    assert(
      overSelf !== "true",
      `拖回自己项目不应高亮：data-drag-over=${overSelf}`,
    );
    await page.mouse.up();
    await sleep(900);
    assert((await dialogCount(page)) === 0, "拖回自己项目不应弹确认框");
    result.sameTargetNoop = true;

    // 3) 项目 A → 项目 B
    const headerB = headerByDir(page, projectB.primaryPath);
    await dragRowTo(page, row, headerB);
    const overB = await headerB.getAttribute("data-drag-over");
    assert(overB === "true", `悬停项目 B 未高亮：data-drag-over=${overB}`);
    await page.mouse.up();
    await confirmMove(page, join(shotsDir, "confirm-b.png"));
    await ensureRowInGroup(page, projectB.primaryPath, headerB);
    await page.screenshot({ path: join(shotsDir, "moved-to-b.png") });

    // A 组内不应再有会话行（同一时刻全局只有这一条会话）
    const inA = await page.evaluate((dir) => {
      const header = [...document.querySelectorAll("[data-project-drop]")].find(
        (el) => el.getAttribute("data-project-drop") === dir,
      );
      const group = header?.closest('[data-slot="collapsible"]');
      return Boolean(group?.querySelector('[data-slot="aui_thread-list-item"]'));
    }, projectA.primaryPath);
    assert(!inA, "移动到 B 后 A 组内仍有会话行");
    result.movedToB = true;

    console.log("[e2e] 通过：全局对话 → 项目 A；拖回自身无操作；A → B");
    ok = true;
  } finally {
    try {
      await app?.close();
    } catch {
      /* 已退出 */
    }
    mock.server.close();
    stopDevServer();
    writeFileSync(
      "/tmp/kova-session-drag-e2e.json",
      JSON.stringify({ ...result, ok }, null, 2),
    );
    if (ok) {
      if (!keep) {
        for (const dir of [dataDir, projectDirA, projectDirB]) {
          try {
            rmSync(dir, { recursive: true, force: true });
          } catch {
            /* 清扫失败非致命 */
          }
        }
      }
      console.log(
        keep
          ? `[e2e] PASS — kept data: ${dataDir}; projects: ${projectDirA}, ${projectDirB}; screenshots: ${shotsDir}`
          : `[e2e] PASS — screenshots: ${shotsDir}`,
      );
    } else {
      console.log(
        `[e2e] FAIL — kept data: ${dataDir}; projects: ${projectDirA}, ${projectDirB}; screenshots: ${shotsDir}`,
      );
    }
  }
}

run().catch((error) => {
  console.error(
    "[e2e] failed:",
    error instanceof Error ? error.stack : String(error),
  );
  process.exitCode = 1;
});

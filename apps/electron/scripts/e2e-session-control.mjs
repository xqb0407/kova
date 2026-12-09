#!/usr/bin/env node
/**
 * 跨会话调度 UI 级 E2E（mock OpenAI + 真实 Electron + 真实 sidecar + 真实 DOM）：
 *   node apps/electron/scripts/e2e-session-control.mjs
 *   或 bun run --filter kova-electron-main e2e:session-control
 *
 * 覆盖：
 *  1. composer 发送后出现 session_create 审批卡，卡上摘要是人类可读的「新会话：…」
 *  2. 批准后工具行出现「新建会话」，随后「等待会话」→「已完成」
 *  3. 子会话出现在侧栏（标题由 mock 标题请求确定性生成「E2E 子会话」）
 *  4. 点工具行的「打开」→ 主区切到子会话，看到子会话的 prompt 与结果 "42"
 *  5. 父会话最终回复 "parent done"
 *
 * 前置：playwright-core、electron、bun；渲染层复用已在跑的 next dev，
 * 没有则自动拉起（结束只杀自己拉起的那个）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockOpenAI } from "./mock-openai-server.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
// 专用端口：绝不复用 3000——那可能是另一个工作区（原仓库）的 next dev，
// 用它测本 worktree 的 UI 会拿到旧渲染层（实测：审批卡直接不出现）。
const devPort = Number(process.env.KOVA_E2E_PORT ?? 3107);
const devUrl = process.env.KOVA_DEV_URL ?? `http://localhost:${devPort}`;
const keep = process.env.KEEP === "1";
const PROMPT =
  "E2E_SESSION_CONTROL_START 请创建一个新会话，让它算 6*7，然后等它完成并把结果告诉我";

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
/** 安装版本：用于把「本次更新内容」弹窗标记为已读（否则它会盖住审批卡）。 */
const appVersion = JSON.parse(readFileSync(join(electronDir, "package.json"), "utf8")).version;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(message) {
  throw new Error(message);
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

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
  // 不经过 `bun run --filter desktop dev`：那条命令固定 next 默认端口，
  // 会撞上别的 worktree。直接指定本 worktree 的 next 二进制与专用端口。
  nextProc = spawn(
    join(repo, "apps/desktop/node_modules/.bin/next"),
    ["dev", "-p", String(devPort)],
    {
      cwd: join(repo, "apps/desktop"),
      stdio: "inherit",
      detached: process.platform !== "win32",
    },
  );
  for (let i = 0; i < 150; i += 1) {
    if (await reachable()) {
      console.log("[e2e] next dev ready");
      return;
    }
    await sleep(1000);
  }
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
  const out = join(electronDir, "dist", "main.cjs");
  if (existsSync(out)) return;
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

function checkPrereqs() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) fail("bun not found as an absolute path (set BUN_BIN)");
  try {
    execFileSync(bunBin, ["--version"], { stdio: "ignore" });
  } catch {
    fail(`bun is not executable: ${bunBin}`);
  }
}

async function waitFor(fn, label, timeoutMs = 60_000, intervalMs = 500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const bodyText = (page) => page.evaluate(() => document.body.innerText);
async function containsText(page, needle) {
  return (await bodyText(page)).includes(needle);
}

async function main() {
  checkPrereqs();
  ensureElectronMain();
  await ensureDevServer();

  const mock = await startMockOpenAI({ log: (line) => console.log(line) });
  console.log(`[e2e] mock OpenAI: ${mock.baseUrl}`);

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-session-control-"));
  const shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  execFileSync(bunBin, [join(scriptDir, "e2e-session-control-seed.ts"), dataDir, mock.baseUrl], {
    stdio: "inherit",
  });

  let app;
  let shotIndex = 0;
  let activePage = null;
  const shot = async (page, name) => {
    shotIndex += 1;
    await page.screenshot({ path: join(shotsDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`) });
  };

  try {
    app = await _electron.launch({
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
    activePage = page;
    const consoleErrors = [];
    page.on("console", (m) => {
      if (m.type() === "error") {
        consoleErrors.push(m.text().slice(0, 300));
        console.log(`[renderer:error] ${m.text().slice(0, 300)}`);
      }
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`));
    await page.waitForLoadState("domcontentloaded");
    await sleep(1500);

    // 隔离库的 localStorage 是空的：跳过首次引导，固定中文（用例按中文字面量定位）
    await page.evaluate((version) => {
      try {
        localStorage.setItem("onboarding.completed.v1", "1");
        // 预置「更新内容已读」：隔离库首次启动会在 2s 后弹出 changelog 对话框，
        // 它的 overlay 会拦截审批卡的点击（实测）。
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

    // 关掉可能的首启引导覆盖层（与 e2e-chat 同款）
    await page.evaluate(() => {
      const overlays = Array.from(document.querySelectorAll("div.fixed.inset-0"));
      for (const el of overlays) {
        const z = getComputedStyle(el).zIndex;
        if (z && Number(z) >= 50) el.remove();
      }
    });
    await sleep(300);

    // 输入并发送
    const composer = page.locator(".cm-content").last();
    if ((await composer.count()) === 0) fail("composer not found");
    await page.evaluate(() => document.querySelector(".cm-content")?.focus?.());
    await sleep(200);
    await page.keyboard.type(PROMPT, { delay: 10 });
    await sleep(300);
    await page.keyboard.press("Enter");

    // 失败时保留现场（必须在 app 关闭前截图/取正文）
    try {
      // 1) 审批卡：摘要应是人话，不是裸 JSON。
      //    必须用一个「当前不存在也算未来会匹配」的组合 locator——先在发送后
      //    再判断哪个按钮存在，否则会锁死在一个永远不会出现的按钮上。
      //    canRemember 的卡是「仅这一次」，其余是「批准」。
      const approval = page.getByRole("button", { name: /批准|仅这一次/ }).first();
      await waitFor(async () => (await approval.count()) > 0, "session_create approval card", 30_000, 100);
      await shot(page, "approval-card");
      await waitFor(() => containsText(page, "新会话："), "human-readable approval summary", 10_000);
      await approval.click({ timeout: 10_000 });
      console.log("[e2e] approved session_create");

      // 2) 工具行与等待结果：工具的卡片收在「本轮过程」折叠组里，先展开
      // 折叠是两层（外层 turn summary + 内层 tool group），运行中自动摊开、
      // 收尾自动收起。用稳定 data-slot 定位，自适应点击：目标挂载即停手，
      // 不依赖文案（外层标签收尾后会从「本轮过程」变成「已工作 N 秒」）。
      const turnSummaryButton = () => page.locator('[data-slot="aui_turn-summary"] button').first();
      const toolGroupButton = () => page.locator('[data-slot="tool-group-trigger"]').first();
      async function ensureMounts(trigger, target, seconds) {
        const deadline = Date.now() + seconds * 1000;
        let lastClickAt = 0;
        while (Date.now() < deadline) {
          if ((await target().count()) > 0) return true;
          if ((await trigger().count()) > 0 && Date.now() - lastClickAt > 1_200) {
            await trigger().click().catch(() => {});
            lastClickAt = Date.now();
          }
          await sleep(350);
        }
        return (await target().count()) > 0;
      }
      // 先把父轮跑完（最终回答出现），折叠状态才稳定：运行中组会自动摊开、
      // 收尾又自动收起，提前点开合会打架。
      await waitFor(() => containsText(page, "parent done"), "parent final answer", 90_000);
      await waitFor(
        async () => (await turnSummaryButton().count()) > 0,
        "turn summary button",
        15_000,
      );
      // 展开过程区后，工具行可能是平铺，也可能再套一层 tool group（≥2 个未
      // 归类工具）。两种结构一起处理：优先点存在的内层组，否则点外层摘要。
      assert(
        await (async () => {
          const deadline = Date.now() + 20_000;
          let lastTurnClick = 0;
          let lastGroupClick = 0;
          while (Date.now() < deadline) {
            if (await containsText(page, "新建会话")) return true;
            if ((await toolGroupButton().count()) > 0) {
              if (Date.now() - lastGroupClick > 1_200) {
                await toolGroupButton().click().catch(() => {});
                lastGroupClick = Date.now();
              }
            } else if (Date.now() - lastTurnClick > 1_200) {
              await turnSummaryButton().click().catch(() => {});
              lastTurnClick = Date.now();
            }
            await sleep(350);
          }
          return containsText(page, "新建会话");
        })(),
        "session_create tool row did not appear",
      );
      console.log("[e2e] tool rows visible");
      await waitFor(() => containsText(page, "等待会话"), "session_wait tool row", 30_000);
      await waitFor(() => containsText(page, "已完成"), "session_wait completed", 30_000);
      await shot(page, "tool-rows");

      // 3) 子会话进侧栏（标题来自 mock 的标题请求）
      await waitFor(
        async () =>
          (await containsText(page, "E2E 子会话")) ||
          (await containsText(page, "SESSION_CONTROL_CHILD")),
        "child conversation in sidebar",
        60_000,
      );

      // 4) 点「打开」切到子会话
      const openChip = page.locator('[role="button"]', { hasText: "打开" }).first();
      await waitFor(async () => (await openChip.count()) > 0, "open-session chip", 30_000);
      await openChip.click();
      await waitFor(
        () => containsText(page, "compute 6*7"),
        "child conversation prompt visible after navigation",
        30_000,
      );
      await waitFor(() => containsText(page, "42"), "child answer visible", 30_000);
      // 子会话的派发标识：输入框上方的来源条 + 侧栏行首徽标
      await waitFor(
        () => containsText(page, "由会话"),
        "delegation source bar in child conversation",
        30_000,
      );
      await waitFor(
        async () =>
          (await page.locator('[data-slot="aui_delegation-source-note"]').count()) > 0,
        "delegation source note element",
        10_000,
      );
      assert(
        (await page.locator('[data-slot="aui_thread-list-item-delegated"]').count()) > 0,
        "delegated badge missing from sidebar",
      );
      await shot(page, "child-conversation");
    } catch (error) {
      await shot(page, "failure").catch(() => {});
      const text = await page.evaluate(() => document.body.innerText).catch(() => "");
      console.error(`[e2e] failure screenshot dir: ${shotsDir}`);
      console.error(`[e2e] body (tail):\n${text.slice(-3000)}`);
      throw error;
    }

    const text = await bodyText(page);
    assert(text.includes("E2E 子会话") || text.includes("SESSION_CONTROL_CHILD"), "child session missing from sidebar");
    assert(consoleErrors.length === 0, `renderer errors: ${consoleErrors.join(" | ")}`);

    writeFileSync(
      join(dataDir, "result.json"),
      JSON.stringify({ ok: true, prompt: PROMPT, shotsDir, consoleErrors }, null, 2),
    );
    console.log("\nALL PASS");
  } finally {
    await app?.close().catch(() => {});
    stopDevServer();
    mock.server.close();
    if (keep) {
      console.log(`[e2e] kept data dir: ${dataDir}`);
      console.log(`[e2e] screenshots: ${shotsDir}`);
    } else {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error(`\nFAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});

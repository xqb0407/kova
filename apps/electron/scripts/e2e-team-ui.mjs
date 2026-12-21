#!/usr/bin/env node
/**
 * Agent Teams 面板 UI 级 E2E（mock OpenAI + 真实 Electron + 真实 sidecar + 真实 DOM）：
 *   node apps/electron/scripts/e2e-team-ui.mjs
 *   或 bun run --filter kova-electron-main e2e:team-ui
 *
 * 覆盖：
 *  1. 团队 tab 渲染种子团队（copy 隔离）
 *  2. 成员卡内联审批：冷会话挂起审批走 list_pending，点击「批准」走 tool_confirm
 *  3. 陈旧审批结算后成员降级为「已中断」并出现「重试该成员」
 *  4. 成员消息输入框挂在成员卡下方，切到黑板 tab 自动收起
 *  5. 黑板笔记展示 + 输入新笔记落盘 team.json
 *  6. 点击重试续聊：真实 sidecar 派发成员会话，mock 返回报告，成员完成
 *  7. 打开成员会话：团队任务书/继续任务渲染为 user 气泡内的蓝色芯片，点击展开原文
 *
 * 前置：playwright-core、electron、bun；渲染层复用已在跑的 next dev，
 * 没有则自动拉起（结束只杀自己拉起的那个）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockOpenAI } from "./mock-openai-server.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
const devPort = Number(process.env.KOVA_E2E_PORT ?? 3107);
const devUrl = process.env.KOVA_DEV_URL ?? `http://localhost:${devPort}`;
const keep = process.env.KEEP === "1";
const TEAM_DIR_IN_DATA = join("sessions", "teams", "team-e2e-ui");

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
  execFileSync(bunBin, ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

async function waitFor(fn, label, timeoutMs = 30_000, intervalMs = 200) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const bodyText = (page) => page.evaluate(() => document.body.innerText);

async function openLeaderSession(page, title) {
  const groups = page.locator("[data-project-drop-id]");
  const groupCount = await groups.count();
  for (let i = 0; i < groupCount; i += 1) {
    const group = groups.nth(i);
    if ((await group.getAttribute("aria-expanded")) !== "true") {
      await group.click().catch(() => {});
      await sleep(250);
    }
  }
  const row = page.locator('[data-slot="aui_thread-list-item"]', { hasText: title }).first();
  await row.waitFor({ state: "visible", timeout: 30_000 });
  await row.click();
  await page
    .locator('[data-slot="aui_thread-viewport"]')
    .first()
    .waitFor({ state: "visible", timeout: 30_000 });
}

async function openTeamPanel(page) {
  const expand = page.getByRole("button", { name: "展开 Agent 面板", exact: true }).first();
  if (await expand.isVisible().catch(() => false)) {
    await expand.click().catch(() => {});
  } else {
    await page.evaluate(() => window.dispatchEvent(new Event("agent-panel:open")));
  }
  await sleep(900);
  const panel = page.locator("#agent-panel");
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if ((await panel.count()) === 0) {
      await sleep(300);
      continue;
    }
    const text = await panel.innerText().catch(() => "");
    if (text.includes("E2E 团队 UI 冒烟")) return panel;
    // 空态卡片或已打开 tab：直接点「团队」
    const teamLabel = panel.getByText("团队", { exact: true }).first();
    if (await teamLabel.isVisible().catch(() => false)) {
      await teamLabel.click().catch(() => {});
      await sleep(500);
      if ((await panel.innerText().catch(() => "")).includes("E2E 团队 UI 冒烟")) return panel;
    }
    // 已有其他 tab 时走「新标签页」菜单
    const newTab = panel.getByRole("button", { name: /新标签/ }).first();
    if (await newTab.isVisible().catch(() => false)) {
      await newTab.click().catch(() => {});
      await sleep(250);
      const menuTeam = page.getByRole("menuitem", { name: /团队/ }).first();
      if (await menuTeam.isVisible().catch(() => false)) {
        await menuTeam.click().catch(() => {});
      } else {
        const menuText = page.getByText("团队", { exact: true }).last();
        if (await menuText.isVisible().catch(() => false)) {
          await menuText.click().catch(() => {});
        }
      }
      await sleep(500);
      if ((await panel.innerText().catch(() => "")).includes("E2E 团队 UI 冒烟")) return panel;
    }
    await sleep(300);
  }
  throw new Error("team panel/tab not opened");
}

async function main() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) fail("bun not found as an absolute path (set BUN_BIN)");
  ensureElectronMain();
  await ensureDevServer();

  const mock = await startMockOpenAI({ log: (line) => console.log(line) });
  console.log(`[e2e] mock OpenAI: ${mock.baseUrl}`);

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-team-ui-"));
  const shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  execFileSync(bunBin, [join(scriptDir, "e2e-team-ui-seed.ts"), dataDir, mock.baseUrl], {
    stdio: "inherit",
  });

  let app;
  let shotIndex = 0;
  const shot = async (page, name) => {
    shotIndex += 1;
    await page.screenshot({
      path: join(shotsDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`),
    });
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
        // 本机若开着系统代理，Bun fetch 可能把 127.0.0.1 的 mock 也送进代理；
        // E2E 显式直连，确保 mock provider 稳定命中
        KOVA_SIDECAR_PROXY: "off",
      },
      timeout: 60_000,
    });
    const page = await app.firstWindow({ timeout: 60_000 });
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

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1480, 1000);
    });

    // 隔离库 localStorage 为空：跳过引导、固定中文、标记更新日志已读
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
    await sleep(2500);
    await page.evaluate(() => {
      for (const el of Array.from(document.querySelectorAll("div.fixed.inset-0"))) {
        const z = getComputedStyle(el).zIndex;
        if (z && Number(z) >= 50) el.remove();
      }
    });
    await sleep(300);

    try {
      // 1. 打开队长会话 → 团队面板
      await openLeaderSession(page, "E2E 团队队长");
      const panel = await openTeamPanel(page);
      await panel.getByText("E2E 团队 UI 冒烟").first().waitFor({ timeout: 15_000 });
      await shot(page, "team-panel");

      // 2. 成员卡内联审批（冷会话从 list_pending 拉回）
      await panel.getByText("请求执行").first().waitFor({ timeout: 15_000 });
      await waitFor(
        async () => (await panel.innerText()).includes("echo hi"),
        "approval preview",
        10_000,
      );
      const approvalText = await panel.innerText();
      assert(
        !approvalText.includes('cd "'),
        "approval preview should strip the cd <worktree> prefix",
      );
      await shot(page, "inline-approval");
      const approve = panel.getByRole("button", { name: "批准", exact: true }).first();
      await approve.waitFor({ state: "visible", timeout: 10_000 });
      await approve.click();
      console.log("[e2e] inline approval clicked");

      // 3. 陈旧审批结算 → 成员降级为已中断，出现重试按钮
      await waitFor(
        async () => !(await panel.innerText()).includes("请求执行"),
        "approval settled",
        15_000,
      );
      await waitFor(
        async () => (await panel.innerText()).includes("已中断"),
        "member becomes interrupted after stale approval",
        20_000,
      );
      const retryButton = panel.getByRole("button", { name: "重试该成员", exact: true }).first();
      await retryButton.waitFor({ state: "visible", timeout: 10_000 });
      await shot(page, "interrupted");

      // 4. 成员消息输入框挂载在成员卡下方；切到黑板 tab 自动收起
      const messageButton = panel.getByRole("button", { name: "发消息", exact: true }).first();
      await messageButton.click();
      const messageBox = panel.locator('textarea[placeholder="补充要求或新信息…"]');
      await messageBox.waitFor({ state: "visible", timeout: 5000 });
      await panel.getByRole("button", { name: "黑板", exact: true }).first().click();
      await panel
        .getByText("初始黑板笔记：先处理审批再续聊")
        .first()
        .waitFor({ timeout: 10_000 });
      assert(
        (await messageBox.count()) === 0 || !(await messageBox.isVisible()),
        "member message composer must hide after switching to the blackboard tab",
      );
      await shot(page, "blackboard");

      // 5. 黑板写入新笔记并落盘
      const noteBox = panel.locator(
        'textarea[placeholder="写一条黑板笔记（队长和所有成员都能看到）"]',
      );
      await noteBox.waitFor({ state: "visible", timeout: 10_000 });
      await noteBox.fill("E2E 黑板新笔记");
      await noteBox.press("Enter");
      await waitFor(
        async () => (await panel.innerText()).includes("E2E 黑板新笔记"),
        "new blackboard note rendered",
        10_000,
      );
      await waitFor(
        () => {
          try {
            const saved = JSON.parse(
              readFileSync(join(dataDir, TEAM_DIR_IN_DATA, "team.json"), "utf8"),
            );
            return (saved.notes ?? []).some(
              (note) => note.text === "E2E 黑板新笔记" && note.author === "lead",
            );
          } catch {
            return false;
          }
        },
        "blackboard note persisted to team.json",
        10_000,
      );
      console.log("[e2e] blackboard note persisted");

      // 6. 回到成员 view，点击重试续聊 → sidecar 派发成员会话
      await panel.getByRole("button", { name: "成员", exact: true }).first().click();
      await retryButton.waitFor({ state: "visible", timeout: 10_000 });
      await retryButton.click();
      await waitFor(
        async () => (await panel.innerText()).includes("E2E 团队成员完成：验证通过"),
        "member retry completed report",
        30_000,
      );
      await waitFor(
        () => {
          try {
            const saved = JSON.parse(
              readFileSync(join(dataDir, TEAM_DIR_IN_DATA, "team.json"), "utf8"),
            );
            const member = saved.members?.find((item) => item.name === "api");
            const task = saved.tasks?.find((item) => item.id === "1");
            return member?.status === "completed" && task?.status === "completed";
          } catch {
            return false;
          }
        },
        "member/task completed after retry",
        15_000,
      );
      await shot(page, "retry-completed");
      console.log("[e2e] member retry completed");

      // 7. 打开成员会话：团队任务书/继续任务渲染为 user 气泡里的芯片
      await panel.getByRole("button", { name: "api", exact: true }).first().click();
      await waitFor(
        async () => (await page.locator('[data-slot="aui_team-prompt-chip"]').count()) >= 2,
        "team prompt chips in member session",
        20_000,
      );
      const chipTexts = await page
        .locator('[data-slot="aui_team-prompt-chip"]')
        .allTextContents();
      assert(
        chipTexts.some((text) => text.includes("团队任务书")),
        `missing brief chip: ${chipTexts.join(" | ")}`,
      );
      assert(
        chipTexts.some((text) => text.includes("继续任务")),
        `missing continuation chip: ${chipTexts.join(" | ")}`,
      );
      await shot(page, "member-chips");
      await page
        .locator('[data-slot="aui_team-prompt-chip"]', { hasText: "团队任务书" })
        .first()
        .click();
      await waitFor(
        async () => (await bodyText(page)).includes("Team goal: E2E 团队 UI 冒烟"),
        "team brief popover full text",
        10_000,
      );
      await shot(page, "member-chip-popover");
      console.log("[e2e] member prompt chips OK");
    } catch (error) {
      await shot(page, "failure").catch(() => {});
      const text = await bodyText(page).catch(() => "");
      console.error(`[e2e] failure screenshot dir: ${shotsDir}`);
      console.error(`[e2e] body (tail):\n${text.slice(-3000)}`);
      throw error;
    }

    assert(consoleErrors.length === 0, `renderer errors: ${consoleErrors.join(" | ")}`);
    writeFileSync(
      join(dataDir, "result.json"),
      JSON.stringify({ ok: true, shotsDir, consoleErrors }, null, 2),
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

#!/usr/bin/env node
/**
 * 审查面板目标定位 E2E（隔离数据目录 + 真实 Electron + 真实渲染层 + 真实 git）：
 *   node apps/electron/scripts/e2e-review-targeting.mjs
 *   或 bun run --filter kova-electron-main e2e:review-targeting
 *
 * 覆盖业务操作路径下的审查定位与交付物卡：
 *  1. 多仓库容器（alpha main / beta feature/beta / beta-wt feature/wt /
 *     beta-wt2 feature/wt2）：工具行「编辑/写入」点击 → 按焦点文件落到 beta；
 *     仓库选择器文案带当前分支，可切到两个 worktree 看各自 diff；手动切换后
 *     再点同一工具行回到该入口仓库；同会话第二个工具行按焦点切到 alpha；
 *  2. Git 面板文件行点击 → 审查标签落到当前活跃仓库并定位该文件；
 *  3. 多文件夹项目（工作区=alpha，附加 folder=beta）：点 beta 文件工具行落到
 *     beta 且选择器仍出现；`/review` 命令新开标签默认 workspace 仓库 alpha；
 *     快速查看 → 仓库「变更」菜单落到该仓库；
 *  4. worktree 会话（workspace=beta-wt）：相对焦点文件落到自己的 worktree；
 *  5. 检查点卡逐文件「审查」：git 快照卡落到专门审查面板 ChangesPanel
 *     （检查点模式），非 git 目录所有权卡落到 OwnershipTurnReview；
 *  6. md 交付物预览卡：悬停「打开」淡出、操作条原位出现且按钮不重叠，
 *     「复制路径」可用。
 *
 * 沙箱纪律：KOVA_DATA_DIR + KOVA_CREDENTIALS_FILE + PI_CHECKPOINT_DIR 全部隔离。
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
const devPort = Number(process.env.KOVA_E2E_PORT ?? 3000);
const devUrl = process.env.KOVA_DEV_URL ?? `http://localhost:${devPort}`;
const keep = process.env.KEEP === "1";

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

async function waitFor(fn, label, timeoutMs = 30_000, intervalMs = 250) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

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

function initRepo(dir, branch, files) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", branch);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  git(dir, "add", "-A");
  commit(dir, "init");
}

/** 搭多项目/多分支/多 worktree 仓库树 */
function makeRepos(base) {
  const ws = join(base, "ws");
  const alpha = join(ws, "alpha");
  const beta = join(ws, "beta");
  const wt1 = join(ws, "beta-wt");
  const wt2 = join(ws, "beta-wt2");

  initRepo(alpha, "main", {
    "alpha-only.txt": "alpha base\n",
    "README.md": "# alpha\n",
  });
  writeFileSync(join(alpha, "alpha-only.txt"), "alpha changed\n");

  initRepo(beta, "main", {
    "beta-only.txt": "beta base\n",
    "beta-cp.txt": "cp base\n",
    "wt-only.txt": "wt base\n",
    "wt2-only.txt": "wt2 base\n",
    "README.md": "# beta\n",
  });
  git(beta, "checkout", "-q", "-b", "feature/beta");
  writeFileSync(join(beta, "beta-only.txt"), "beta changed\n");

  git(beta, "worktree", "add", "-q", "-b", "feature/wt", wt1, "main");
  writeFileSync(join(wt1, "wt-only.txt"), "wt changed\n");

  git(beta, "worktree", "add", "-q", "-b", "feature/wt2", wt2, "main");
  writeFileSync(join(wt2, "wt2-only.txt"), "wt2 changed\n");

  return { ws: realpathSync(ws), alpha: realpathSync(alpha), beta: realpathSync(beta) };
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
      KOVA_WORKTREES_DIR: join(dataDir, "worktrees"),
      // sidecar 条目所有权检查点落盘：隔离进沙箱，不碰用户 ~/.kova/checkpoints
      PI_CHECKPOINT_DIR: join(dataDir, "checkpoints"),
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

  const base = mkdtempSync(join(tmpdir(), "kova-e2e-review-"));
  const repos = makeRepos(base);
  const dataDir = join(base, "data");
  mkdirSync(dataDir, { recursive: true });
  const notes = join(base, "notes");
  mkdirSync(notes, { recursive: true });
  const notesPath = realpathSync(notes);
  execFileSync(
    bunBin,
    [join(scriptDir, "e2e-review-targeting-seed.ts"), dataDir, repos.ws, notesPath],
    { stdio: "inherit" },
  );

  let app = null;
  let passed = false;
  try {
    const launched = await launchApp(dataDir);
    app = launched.app;
    const page = launched.page;

    const hostInvoke = (cmd, args = {}) =>
      page.evaluate(
        async ({ cmd, args }) => {
          const res = await window.kovaHost.invoke(cmd, args);
          if (!res || res.ok !== true) throw new Error(`${cmd}: ${res?.error}`);
          return res.value;
        },
        { cmd, args },
      );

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

    const openSession = async (title) => {
      await expandSidebarGroups();
      const row = page
        .locator('[data-slot="aui_thread-list-item"]', { hasText: title })
        .first();
      try {
        await row.waitFor({ state: "visible", timeout: 15_000 });
      } catch (error) {
        const dump = await page.evaluate(() => ({
          text: document.body.innerText.slice(0, 1000),
          items: document.querySelectorAll('[data-slot="aui_thread-list-item"]').length,
          slots: Array.from(document.querySelectorAll('[data-slot^="aui_thread"]'))
            .map((el) => el.getAttribute("data-slot"))
            .slice(0, 20),
        }));
        console.error("[e2e] sidebar dump:", JSON.stringify(dump));
        throw error;
      }
      await row.click();
      await sleep(1300);
      await expandSidebarGroups();
    };

    const expandLatestTurn = async () => {
      const button = page
        .locator('[data-slot="aui_turn-summary"] button[aria-expanded="false"]')
        .last();
      if ((await button.count()) > 0) {
        await button.click({ timeout: 5_000 }).catch(() => {});
        await sleep(700);
      }
    };

    const expandToolGroups = async () => {
      const triggers = await page.locator('[data-slot="tool-group-trigger"]').all();
      for (const trigger of triggers) {
        const expanded = await trigger.getAttribute("aria-expanded").catch(() => null);
        if (expanded !== "true") {
          await trigger.click({ timeout: 5_000 });
          await sleep(600);
        }
      }
    };

    const clickToolRow = async (fileName) => {
      await expandLatestTurn();
      await expandToolGroups();
      const row = page
        .locator('[data-slot="aui_tool-row"]', { hasText: fileName })
        .first();
      try {
        await row.waitFor({ state: "visible", timeout: 15_000 });
      } catch (error) {
        const dump = await page.evaluate(() => ({
          text: document.body.innerText.slice(0, 1500),
          toolRows: Array.from(document.querySelectorAll('[data-slot="aui_tool-row"]'))
            .map((el) => el.innerText.replace(/\s+/g, " ").trim())
            .slice(0, 10),
          summaries: Array.from(document.querySelectorAll('[data-slot="aui_turn-summary"]'))
            .map((el) => ({ text: el.innerText.replace(/\s+/g, " ").trim(), expanded: el.querySelector("button")?.getAttribute("aria-expanded") })),
          groups: Array.from(document.querySelectorAll('[data-slot*="tool-group"]'))
            .map((el) => ({ slot: el.getAttribute("data-slot"), expanded: el.getAttribute("aria-expanded"), text: el.innerText.replace(/\s+/g, " ").trim().slice(0, 120) })),
        }));
        console.error("[e2e] tool row dump:", JSON.stringify(dump));
        throw error;
      }
      await row.getByText(fileName, { exact: true }).first().click();
      await sleep(300);
    };

    const panel = () => page.locator('[data-slot="changes-panel"]').first();
    const panelText = async () => (await panel().innerText()).replace(/\s+/g, " ");
    const waitPanelText = (needle, timeout = 15_000) =>
      waitFor(
        async () => (await panelText()).includes(needle),
        `changes-panel contains ${needle}`,
        timeout,
      );

    const repoTrigger = () =>
      page.locator('[data-slot="changes-panel"] [aria-label="审查仓库"]').first();
    const waitTrigger = (label, timeout = 15_000) =>
      waitFor(
        async () => (await repoTrigger().innerText()).replace(/\s+/g, " ").includes(label),
        `repo trigger contains ${label}`,
        timeout,
      );
    const selectRepo = async (label) => {
      await repoTrigger().click();
      const item = page
        .locator('[data-slot="select-item"]', { hasText: label })
        .first();
      await item.waitFor({ timeout: 5_000 });
      await item.click();
      await sleep(500);
    };

    // ---- 1) 多仓库容器：focus 定位 + 多分支/worktree 切换 ----
    await openSession("E2E 多仓库审查");
    await clickToolRow("beta-only.txt");
    await panel().waitFor({ timeout: 15_000 });
    await waitTrigger("beta · feature/beta");
    await waitPanelText("beta-only.txt");
    console.log("[e2e] multi-repo focus lands on beta OK");

    await repoTrigger().click();
    await page.locator('[data-slot="select-item"]').first().waitFor({ timeout: 5_000 });
    const optionTexts = (
      await page.locator('[data-slot="select-item"]').allInnerTexts()
    ).map((text) => text.replace(/\s+/g, " ").trim());
    for (const expected of [
      "alpha · main",
      "beta · feature/beta",
      "beta-wt · feature/wt",
      "beta-wt2 · feature/wt2",
    ]) {
      assert(
        optionTexts.some((text) => text.includes(expected)),
        `repo selector missing ${expected}: ${JSON.stringify(optionTexts)}`,
      );
    }
    console.log(`[e2e] repo selector lists branches/worktrees: ${JSON.stringify(optionTexts)}`);
    await page
      .locator('[data-slot="select-item"]', { hasText: "beta-wt · feature/wt" })
      .first()
      .click();
    await waitTrigger("beta-wt · feature/wt");
    await waitPanelText("wt-only.txt");
    const wtText = await panelText();
    assert(!wtText.includes("beta-only.txt"), "switching to beta-wt kept beta diff");
    await selectRepo("beta-wt2 · feature/wt2");
    await waitTrigger("beta-wt2 · feature/wt2");
    await waitPanelText("wt2-only.txt");
    console.log("[e2e] multi-branch/multi-worktree review switching OK");

    // 手动切到别的仓库后，再点同一入口（工具行）必须回到该入口的仓库
    await clickToolRow("beta-only.txt");
    await waitTrigger("beta · feature/beta");
    await waitPanelText("beta-only.txt");
    console.log("[e2e] re-click same tool row resets manual repo override OK");

    // 同一会话的第二个工具行（另一个仓库）按焦点切换目标
    await clickToolRow("alpha-only.txt");
    await waitTrigger("alpha · main");
    await waitPanelText("alpha-only.txt");
    console.log("[e2e] second tool row in same session targets alpha OK");

    // 直连 MCP 工具按 MCP 调用行渲染，不把 mcp__ 前缀原名当普通工具标签
    const mcpRow = page
      .locator('[data-slot="aui_tool-row"]', { hasText: "dbx · dbx_execute_query" })
      .first();
    await mcpRow.waitFor({ state: "visible", timeout: 8_000 });
    const mcpRowText = (await mcpRow.innerText()).replace(/\s+/g, " ");
    assert(
      mcpRowText.includes("MCP 调用") &&
        mcpRowText.includes("dbx · dbx_execute_query") &&
        !mcpRowText.includes("mcp__dbx"),
      `direct MCP row unexpected: ${mcpRowText}`,
    );
    const groupTexts = await page
      .locator('[data-slot="tool-group-trigger"]')
      .allInnerTexts();
    assert(
      groupTexts.some((text) => text.includes("MCP 工具")),
      `work group summary missing MCP count: ${JSON.stringify(groupTexts)}`,
    );
    console.log("[e2e] direct mcp__ tool renders as MCP call OK");

    // 业务入口：Git 面板文件行 → 审查标签定位
    await page.getByRole("button", { name: "新标签", exact: true }).click();
    await page.getByRole("menuitem", { name: "Git", exact: true }).click();
    await sleep(1200);
    const gitChangeRow = page
      .locator('[role="button"][title^="wt2-only.txt"]')
      .first();
    await gitChangeRow.waitFor({ state: "visible", timeout: 15_000 });
    await gitChangeRow.click();
    await waitTrigger("beta-wt2 · feature/wt2");
    await waitPanelText("wt2-only.txt");
    console.log("[e2e] git panel file row opens review on its repo OK");

    // ---- 2) 多文件夹项目：workspace=alpha，焦点在 beta ----
    await openSession("E2E 项目跨仓库审查");
    await clickToolRow("beta-only.txt");
    await waitTrigger("beta · feature/beta");
    await waitPanelText("beta-only.txt");
    await repoTrigger().click();
    await page.locator('[data-slot="select-item"]').first().waitFor({ timeout: 5_000 });
    const projectOptions = (
      await page.locator('[data-slot="select-item"]').allInnerTexts()
    ).map((text) => text.replace(/\s+/g, " ").trim());
    assert(
      projectOptions.some((text) => text.includes("alpha · main")) &&
        projectOptions.some((text) => text.includes("beta · feature/beta")),
      `project selector missing repos: ${JSON.stringify(projectOptions)}`,
    );
    await page.keyboard.press("Escape");
    console.log("[e2e] multi-folder project focus lands on beta OK");

    // 业务入口：/review 命令新开审查标签，默认落在当前会话 workspace 仓库
    const editor = page.locator(".cm-content").last();
    await editor.click();
    await page.keyboard.type("/review");
    // 命令弹层是异步滤镜结果：直接点中 review 项（data-item-option），
    // 不依赖「回车选中高亮项」的时序（曾把 "/review" 当普通消息发出去）
    const reviewOption = page.locator('[data-item-option="review"]').first();
    try {
      await reviewOption.waitFor({ state: "visible", timeout: 10_000 });
    } catch (error) {
      const options = await page
        .locator("[data-item-option]")
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-item-option")));
      console.error("[e2e] composer command options:", JSON.stringify(options));
      throw error;
    }
    await reviewOption.click();
    await sleep(1200);
    await waitTrigger("alpha · main");
    await waitPanelText("alpha-only.txt");
    console.log("[e2e] /review command opens review on workspace repo OK");

    // 业务入口：快速查看 → 仓库「变更」→ 审查标签落到该仓库
    await page.getByRole("button", { name: "快速查看" }).first().click();
    const quickCard = page.locator('[data-slot="quick-view-card"]').first();
    await quickCard.waitFor({ timeout: 10_000 });
    const quickBetaRow = quickCard
      .locator("button", { hasText: "feature/beta" })
      .first();
    await quickBetaRow.waitFor({ state: "visible", timeout: 10_000 });
    await quickBetaRow.hover();
    const quickChangeItem = page.getByRole("menuitem", { name: "变更", exact: true }).first();
    await quickChangeItem.waitFor({ state: "visible", timeout: 5_000 });
    await quickChangeItem.click();
    await sleep(800);
    await waitTrigger("beta · feature/beta");
    await waitPanelText("beta-only.txt");
    console.log("[e2e] quick view repo menu opens review on that repo OK");

    // ---- 3) worktree 会话：workspace=beta-wt，相对焦点 ----
    await openSession("E2E Worktree审查");
    await clickToolRow("wt-only.txt");
    await waitTrigger("beta-wt · feature/wt");
    await waitPanelText("wt-only.txt");
    console.log("[e2e] worktree session focus lands on its own worktree OK");

    // ---- 4) 检查点卡「审查」→ 专门审查面板（检查点模式） ----
    const baseHash = (
      await hostInvoke("git_checkpoint_create", { cwd: repos.beta, tag: "e2e-base" })
    ).hash;
    writeFileSync(join(repos.beta, "beta-cp.txt"), "cp changed\n");
    const afterHash = (
      await hostInvoke("git_checkpoint_create", { cwd: repos.beta, tag: "e2e-after" })
    ).hash;
    assert(baseHash && afterHash && baseHash !== afterHash, "checkpoint hashes invalid");

    await page.evaluate(
      ({ sid, cwd, hash, afterHash }) => {
        localStorage.setItem(
          `pi-run-cp:${sid}`,
          JSON.stringify([
            {
              cwd,
              hash,
              afterHash,
              files: 1,
              added: 1,
              removed: 1,
              paths: ["beta-cp.txt"],
              version: 2,
              anchorIndex: 0,
              anchorMessageId: "pi-msg:0",
            },
          ]),
        );
      },
      { sid: "e2e-review-cp", cwd: repos.beta, hash: baseHash, afterHash },
    );

    await openSession("E2E 检查点审查");
    const card = page.locator('[data-slot="aui_message-checkpoint"]').first();
    await card.waitFor({ timeout: 15_000 });
    const header = card.locator('[role="button"][aria-expanded]').first();
    if ((await header.getAttribute("aria-expanded")) !== "true") {
      await header.click();
      await sleep(500);
    }
    await card.getByText("beta-cp.txt").waitFor({ timeout: 10_000 });
    await card.getByRole("button", { name: "审查", exact: true }).first().click();
    await panel().waitFor({ timeout: 15_000 });
    await waitPanelText("检查点改动");
    await waitPanelText("beta-cp.txt");
    console.log("[e2e] checkpoint review opens dedicated ChangesPanel OK");

    // ---- 5) 非 git 目录：所有权审查卡 + md 交付物预览卡（悬停操作） ----
    await page.evaluate(
      ({ sid, cwd }) => {
        localStorage.setItem(
          `pi-run-cp:${sid}`,
          JSON.stringify([
            {
              cwd,
              hash: "",
              files: 1,
              added: 2,
              removed: 0,
              paths: ["app-user-profile-api.md"],
              turnId: "turn-own",
              version: 2,
              anchorIndex: 0,
              anchorMessageId: "pi-msg:0",
            },
          ]),
        );
      },
      { sid: "e2e-review-own", cwd: notesPath },
    );
    await openSession("E2E 交付物与所有权审查");
    const previewCard = page
      .locator('[data-slot="aui_preview-card"]', { hasText: "app-user-profile-api.md" })
      .first();
    await previewCard.waitFor({ state: "visible", timeout: 15_000 });
    const previewCardText = (await previewCard.innerText()).replace(/\s+/g, " ");
    assert(
      previewCardText.includes("app-user-profile-api.md") &&
        previewCardText.includes("文档 · MD"),
      `preview card content unexpected: ${previewCardText}`,
    );

    const pill = previewCard.locator('[data-slot="aui_preview-card-open"]');
    const actions = previewCard.locator('[data-slot="aui_preview-card-actions"]');
    const opacityOf = (loc) =>
      loc.evaluate((el) => Number(getComputedStyle(el).opacity));
    assert((await opacityOf(pill)) > 0.9, "preview open pill not visible before hover");
    // 轮询期间每拍重新对准卡片中心：会话切换/折叠动画可能让卡片位移动，
    // 一次性 hover 会把指针留在旧坐标上（实测偶发 :hover 丢失）
    const hoverCardCenter = async () => {
      const box = await previewCard.boundingBox();
      if (box) {
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      }
    };
    try {
      await waitFor(
        async () => {
          await hoverCardCenter();
          return (await opacityOf(actions)) > 0.9;
        },
        "preview hover actions visible",
        8_000,
        300,
      );
    } catch (error) {
      await page.screenshot({ path: "/tmp/kova-preview-hover-fail.png" });
      const dump = await previewCard.evaluate((el) => {
        const actionsEl = el.querySelector('[data-slot="aui_preview-card-actions"]');
        const rect = el.getBoundingClientRect();
        return {
          hovered: el.matches(":hover"),
          actionsOpacity: actionsEl ? getComputedStyle(actionsEl).opacity : null,
          actionsPointer: actionsEl ? getComputedStyle(actionsEl).pointerEvents : null,
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          elementAtCenter: (() => {
            const hit = document.elementFromPoint(
              rect.x + rect.width / 2,
              rect.y + rect.height / 2,
            );
            return hit
              ? `${hit.tagName}.${String(hit.className).slice(0, 80)}`
              : null;
          })(),
        };
      });
      console.error("[e2e] preview hover dump:", JSON.stringify(dump));
      throw error;
    }
    // 主操作「打开」必须始终可见、可点：悬停只让操作条从它左侧淡入
    assert(
      (await opacityOf(pill)) > 0.9,
      "preview open pill disappeared on hover (cannot click the primary action)",
    );
    const noOverlap = await previewCard.evaluate((el) => {
      const pillEl = el.querySelector('[data-slot="aui_preview-card-open"]');
      const actionsEl = el.querySelector('[data-slot="aui_preview-card-actions"]');
      if (!pillEl || !actionsEl) return null;
      const p = pillEl.getBoundingClientRect();
      const a = actionsEl.getBoundingClientRect();
      return { pillLeft: p.left, pillRight: p.right, actionsLeft: a.left, actionsRight: a.right };
    });
    assert(
      noOverlap && noOverlap.actionsRight <= noOverlap.pillLeft + 0.5,
      `preview hover actions overlap the open pill: ${JSON.stringify(noOverlap)}`,
    );
    const actionLabels = await actions
      .locator("button")
      .evaluateAll((btns) => btns.map((btn) => btn.getAttribute("aria-label")));
    for (const label of ["复制路径", "使用默认应用打开", "在 Finder 中显示"]) {
      assert(
        actionLabels.includes(label),
        `preview hover actions missing ${label}: ${JSON.stringify(actionLabels)}`,
      );
    }
    const boxes = await actions.locator("button").evaluateAll((btns) =>
      btns
        .map((btn) => {
          const r = btn.getBoundingClientRect();
          return { left: r.left, right: r.right, opacity: Number(getComputedStyle(btn).opacity) };
        })
        .sort((a, b) => a.left - b.left),
    );
    for (let i = 1; i < boxes.length; i += 1) {
      assert(
        boxes[i].left >= boxes[i - 1].right - 0.5,
        `preview hover buttons overlap: ${JSON.stringify(boxes)}`,
      );
    }
    await actions.getByRole("button", { name: "复制路径" }).click();
    await waitFor(
      async () => (await page.locator("body").innerText()).includes("已复制"),
      "copy path toast",
      4_000,
    );
    // 悬停状态下仍能点主操作「打开」：直接点胶囊，断言文件标签真的打开
    await pill.click();
    await waitFor(
      async () => (await page.locator("body").innerText()).includes("User Profile API"),
      "preview open pill opens the file tab",
      8_000,
    );
    console.log("[e2e] md preview card hover actions layout + copy + primary open OK");

    // 图片也在产物卡里：正文引用的 png 出「图片」卡，打开走文件标签图片查看器
    const imageCard = page
      .locator('[data-slot="aui_preview-card"]', { hasText: "chart.png" })
      .first();
    await imageCard.waitFor({ state: "visible", timeout: 10_000 });
    const imageCardText = (await imageCard.innerText()).replace(/\s+/g, " ");
    assert(
      imageCardText.includes("chart.png") && imageCardText.includes("图片"),
      `image preview card unexpected: ${imageCardText}`,
    );
    await imageCard.locator('[data-slot="aui_preview-card-open"]').click();
    await waitFor(
      async () => (await page.locator('img[alt="chart.png"]').count()) > 0,
      "image preview opens image viewer",
      8_000,
    );
    console.log("[e2e] image preview card + image viewer open OK");

    // 活动面板「引用文件」：附件行必须是横向布局（图标在左、名称/类型在右），
    // 不能是图标/名称/类型竖排
    await page.evaluate(() => window.dispatchEvent(new Event("agent-panel:open")));
    await sleep(500);
    await page.getByRole("button", { name: "新标签", exact: true }).click();
    await page.getByRole("menuitem", { name: "活动", exact: true }).click();
    await sleep(800);
    const attachSection = page
      .locator("section", { hasText: "引用文件" })
      .first();
    await attachSection.waitFor({ state: "visible", timeout: 10_000 });
    const attachBox = await attachSection.evaluate((section) => {
      const nameNode = Array.from(section.querySelectorAll("div")).find(
        (el) => el.textContent?.trim() === "sales.html",
      );
      if (!nameNode) return null;
      // body 容器 = flex 行：第一个子节点是图标/缩略图，第二个是文本块
      const row = nameNode.parentElement?.parentElement;
      const icon = row?.children[0]?.getBoundingClientRect();
      const text = nameNode.parentElement?.getBoundingClientRect();
      if (!icon || !text) return null;
      return {
        icon: { left: icon.left, right: icon.right, top: icon.top, bottom: icon.bottom },
        text: { left: text.left, right: text.right, top: text.top, bottom: text.bottom },
        section: (() => {
          const r = section.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        })(),
      };
    });
    assert(
      attachBox && attachBox.text.left >= attachBox.icon.right - 0.5,
      `attachment row should lay icon and text horizontally: ${JSON.stringify(attachBox)}`,
    );
    const { x, y, width, height } = attachBox.section;
    await page.screenshot({
      path: "/tmp/kova-attachments-layout.png",
      clip: {
        x: Math.max(0, x - 8),
        y: Math.max(0, y - 8),
        width: width + 16,
        height: height + 16,
      },
    });
    console.log("[e2e] attachment row horizontal layout OK (shot /tmp/kova-attachments-layout.png)");

    const ownCard = page.locator('[data-slot="aui_message-checkpoint"]').first();
    await ownCard.waitFor({ state: "visible", timeout: 15_000 });
    const ownHeader = ownCard.locator('[role="button"][aria-expanded]').first();
    if ((await ownHeader.getAttribute("aria-expanded")) !== "true") {
      await ownHeader.click();
      await sleep(500);
    }
    await ownCard.getByText("app-user-profile-api.md").waitFor({ timeout: 10_000 });
    await ownCard.getByRole("button", { name: "审查", exact: true }).first().click();
    const ownershipReview = page.locator('[data-slot="ownership-turn-review"]').first();
    await ownershipReview.waitFor({ state: "visible", timeout: 15_000 });
    assert(
      (await ownershipReview.innerText()).includes("app-user-profile-api.md"),
      "ownership review did not render the edited file",
    );
    assert(
      (await page.locator('[data-slot="changes-panel"]').count()) === 0,
      "ownership review should not render ChangesPanel",
    );
    console.log("[e2e] ownership checkpoint card opens OwnershipTurnReview OK");

    passed = true;
    console.log("[e2e:review-targeting] PASS");
  } finally {
    try {
      await app?.close();
    } catch {
      /* ignore */
    }
    if (passed && !keep) {
      try {
        rmSync(base, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    } else if (!passed) {
      console.error(`[e2e] kept sandbox for diagnosis: ${base}`);
    }
    stopDevServer();
  }
}

await main();

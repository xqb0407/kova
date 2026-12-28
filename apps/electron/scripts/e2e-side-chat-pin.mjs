#!/usr/bin/env node
/**
 * 辅助会话「置顶到侧边栏」UI 级 E2E（mock OpenAI + 真实 Electron + 真实 sidecar + 真实 DOM）：
 *   node apps/electron/scripts/e2e-side-chat-pin.mjs
 *   或 bun run --filter kova-electron-main e2e:side-chat-pin
 *
 * 覆盖（业务规则逐条落断言）：
 *  1. 空辅助会话：「置顶到侧边栏」菜单项禁用，强制触发点击标签也不动
 *  2. 有内容的辅助会话：置顶前不在侧栏；置顶后标签关闭、主视图切到同一条会话、
 *     只显示副屏自己的消息（继承的父历史不进 UI）、侧栏置顶区出现
 *  3. 提升后在主视图继续对话（驻留 run 复用）；plan 档不再被拒
 *  4. 副屏里挂着审批卡时可以提升：卡原样带到主视图，在主视图拒绝后本轮在主视图收尾
 *  5. 模型生成中拒绝提升（toast 提示 busy），标签保留
 *  6. 协议/存储层（真实 Electron 宿主）：主列表含它且 kind 为空、includeSide 不再把它
 *     当辅助会话、父会话的辅助会话找回列表不再有它、父会话删除后它仍在
 *     （其余辅助会话照常随父会话级联删除）
 *
 * 前置：playwright-core、electron、bun；渲染层复用已在跑的 next dev，
 * 没有则自动拉起（结束只杀自己拉起的那个）。KEEP=1 保留沙箱目录与截图。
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
const devPort = Number(process.env.KOVA_E2E_PORT ?? 3111);
const devUrl = process.env.KOVA_DEV_URL ?? `http://localhost:${devPort}`;
const keep = process.env.KEEP === "1";

// 标记只看最后一条用户消息（见 mock-openai-server 的 decideCompletion）
const PARENT_PROMPT = "E2E_SIDE_PARENT 请回复一句";
const SIDE_PROMPT = "E2E_SIDE_CHAT 副屏提问";
const SIDE_PROMPT_AFTER = "E2E_SIDE_CHAT 提升后继续";
const SIDE_PROMPT_APPROVAL = "E2E_SIDE_CHAT E2E_SIDE_APPROVAL 请跑个命令";
const SIDE_PROMPT_SLOW = "E2E_SIDE_CHAT E2E_SLOW_RUN 慢速输出";
const PARENT_REPLY = "PARENT_E2E_REPLY";
const SIDE_REPLY = "SIDE_CHAT_E2E_REPLY";
const PARENT_TITLE = "E2E 父对话";
const SIDE_TITLE = "E2E 辅助会话";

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
/** 安装版本：用于把「本次更新内容」弹窗标记为已读（否则它会盖住菜单）。 */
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
async function countText(page, needle) {
  const text = await bodyText(page);
  return text.split(needle).length - 1;
}

/** 走渲染层同一条桥（window.kovaHost → Electron 主进程 → sidecar）发协议命令 */
async function piRequest(page, payload, timeoutMs = 30_000) {
  return page.evaluate(
    async ({ payload, timeoutMs }) => {
      const res = await window.kovaHost.invoke("pi_request", { payload, timeoutMs });
      if (!res || res.ok !== true) throw new Error(res?.error ?? "invoke failed");
      return JSON.parse(res.value);
    },
    { payload, timeoutMs },
  );
}

const newTabButton = (page) => page.locator('button[aria-label="新标签"]').first();
const sideChatMenuButton = (page) => page.locator('button[aria-label="辅助会话操作"]').first();
/** 标签胶囊（title 即展示标题）：面板里可能同时开着多个辅助会话标签，
 *  「某条标签关了没」只认它自己的胶囊，不能数菜单按钮 */
const tabChip = (page, title) => page.locator(`div[role="button"][title="${title}"]`);
const tabChipCount = (page) =>
  page.locator('div[role="button"]:has(button[aria-label="关闭标签"])').count();
const sidebarRow = (page, title) =>
  page.locator('[data-slot="aui_thread-list-item"]', { hasText: title });

/**
 * 挑输入框：面板在窗口右半、主对话在左半，DOM 顺序不作保证——按视口横坐标挑
 * （副屏取最靠右的，主对话取最靠左的），选中者打上标记供 locator 定位。
 */
async function pickComposer(page, which) {
  await page.evaluate((which) => {
    for (const el of document.querySelectorAll(".cm-content[data-e2e-pick]")) {
      el.removeAttribute("data-e2e-pick");
    }
    const sorted = Array.from(document.querySelectorAll(".cm-content")).sort(
      (a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left,
    );
    const el = which === "side" ? sorted[sorted.length - 1] : sorted[0];
    el?.setAttribute("data-e2e-pick", which);
  }, which);
  const locator = page.locator(`.cm-content[data-e2e-pick="${which}"]`);
  if ((await locator.count()) === 0) fail(`${which} composer not found`);
  return locator;
}

async function typeInto(page, locator, text) {
  await locator.evaluate((el) => el.focus());
  await sleep(150);
  await page.keyboard.type(text, { delay: 8 });
  await sleep(200);
  await page.keyboard.press("Enter");
}

/** 面板可能收起（提升后新会话的标签桶是空的，会自动收起）：复用应用自己的
 *  展开事件（划词辅助会话入口同款），等到「新标签页」按钮真的露出来、没被
 *  别的层盖住再返回——收起态下按钮仍在 DOM 里，直接点会落到下层元素上 */
async function openPanel(page) {
  await page.evaluate(() => window.dispatchEvent(new Event("agent-panel:open")));
  await waitFor(
    async () =>
      page.evaluate(() => {
        const el = document.querySelector('button[aria-label="新标签"]');
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return hit !== null && el.contains(hit);
      }),
    "panel expanded with new-tab button on top",
    20_000,
    200,
  );
}

async function newSideChat(page) {
  await openPanel(page);
  await newTabButton(page).click();
  const item = page.getByRole("menuitem", { name: "新建辅助会话" });
  await waitFor(async () => (await item.count()) > 0, "new side chat menu item", 5_000, 100);
  await item.click();
  await waitFor(
    async () => (await sideChatMenuButton(page).count()) > 0,
    "side chat tab (⋯ menu button)",
    30_000,
    200,
  );
}

async function openSideChatMenu(page) {
  await sideChatMenuButton(page).click();
  const item = page.getByRole("menuitem", { name: "置顶到侧边栏" });
  await waitFor(async () => (await item.count()) > 0, "pin menu item", 5_000, 100);
  return item;
}

const isDisabled = async (item) =>
  (await item.getAttribute("aria-disabled")) === "true" ||
  (await item.getAttribute("data-disabled")) !== null;

/** 等主视图切到某条会话：面板里已没有它的标签，正文里出现指定文本 */
async function waitForMainView(page, needles, label) {
  await waitFor(
    async () =>
      (await sideChatMenuButton(page).count()) === 0 &&
      (await Promise.all(needles.map((needle) => containsText(page, needle)))).every(Boolean),
    label,
    30_000,
    300,
  );
}

async function main() {
  checkPrereqs();
  ensureElectronMain();
  await ensureDevServer();

  const mock = await startMockOpenAI({ log: (line) => console.log(line) });
  console.log(`[e2e] mock OpenAI: ${mock.baseUrl}`);

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-side-chat-pin-"));
  const shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  execFileSync(bunBin, [join(scriptDir, "e2e-session-control-seed.ts"), dataDir, mock.baseUrl], {
    stdio: "inherit",
  });

  let app;
  let shotIndex = 0;
  const shot = async (page, name) => {
    shotIndex += 1;
    await page
      .screenshot({ path: join(shotsDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`) })
      .catch(() => {});
  };
  const steps = [];
  /** 一步一报：失败时日志里能直接看到走到了哪条业务规则 */
  const pass = (label) => {
    steps.push(label);
    console.log(`[e2e] PASS ${label}`);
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
    const consoleErrors = [];
    page.on("console", (m) => {
      if (m.type() === "error") {
        consoleErrors.push(m.text().slice(0, 300));
        console.log(`[renderer:error] ${m.text().slice(0, 300)}`);
      }
    });
    page.on("pageerror", (e) => {
      consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`);
      console.log(`[renderer:pageerror] ${String(e).slice(0, 300)}`);
    });
    await page.waitForLoadState("domcontentloaded");

    // 隔离库的 localStorage 是空的：跳过首次引导，固定中文（用例按中文字面量定位）
    await page.evaluate((version) => {
      try {
        localStorage.setItem("onboarding.completed.v1", "1");
        // 预置「更新内容已读」：隔离库首次启动会在 2s 后弹出 changelog 对话框
        localStorage.setItem("changelog.seenVersion.v1", version);
        const raw = localStorage.getItem("ui.prefs");
        const prefs = raw ? JSON.parse(raw) : {};
        localStorage.setItem("ui.prefs", JSON.stringify({ ...prefs, locale: "zh" }));
      } catch {
        /* 隐私模式 */
      }
    }, appVersion);
    await page.reload({ waitUntil: "domcontentloaded" });
    // 复用外部 next dev 时首页要现编译：按元素等，不用固定 sleep
    await waitFor(
      async () => (await page.locator(".cm-content").count()) > 0,
      "main composer",
      180_000,
      500,
    );
    await sleep(1500);
    // 关掉可能的首启引导覆盖层（与 e2e-chat 同款）
    await page.evaluate(() => {
      const overlays = Array.from(document.querySelectorAll("div.fixed.inset-0"));
      for (const el of overlays) {
        const z = getComputedStyle(el).zIndex;
        if (z && Number(z) >= 50) el.remove();
      }
    });

    try {
      // ---- 0. 父对话：发一条，等回复与标题（辅助会话需要父转录已落盘）
      await typeInto(page, await pickComposer(page, "main"), PARENT_PROMPT);
      await waitFor(() => containsText(page, PARENT_REPLY), "parent reply", 90_000, 300);
      await waitFor(() => containsText(page, PARENT_TITLE), "parent title in sidebar", 60_000, 300);
      const listed = await piRequest(page, { type: "list_sessions" });
      const parent = listed.sessions.find((s) => s.name === PARENT_TITLE);
      assert(parent, `parent session not in list_sessions: ${JSON.stringify(listed.sessions)}`);
      const parentId = parent.sessionId;
      pass("0 父对话就绪");

      // ---- 1. 空辅助会话：菜单项禁用，强制触发也不动
      await openPanel(page);
      await newSideChat(page);
      let pin = await openSideChatMenu(page);
      await sleep(600); // 等摘要镜像（session_summary）回填
      assert(await isDisabled(pin), "空辅助会话：「置顶到侧边栏」应禁用");
      await shot(page, "empty-disabled");
      // 不用真鼠标点（禁用项不接收指针事件，force 点击会落到别的菜单项上）：
      // 直接派发 DOM click，Radix 的 disabled 守卫应拦下
      await pin.dispatchEvent("click");
      await page.keyboard.press("Escape");
      await sleep(800);
      assert(
        (await sideChatMenuButton(page).count()) > 0,
        "空辅助会话：强制点击后标签不应被关掉",
      );
      const sideList0 = await piRequest(page, { type: "list_sessions", includeSide: true });
      const emptySide = sideList0.sessions.filter(
        (s) => s.kind === "side_chat" && s.parentSessionId === parentId && s.messageCount === 0,
      );
      assert(emptySide.length === 1, "空辅助会话：应仍是父会话名下的 side_chat");
      pass("1 空会话禁用");
      // 关掉空标签
      await page.locator('button[aria-label="关闭标签"]').first().click({ force: true });
      await waitFor(
        async () => (await sideChatMenuButton(page).count()) === 0,
        "empty side chat tab closed",
        10_000,
        200,
      );

      // ---- 2. 有内容的辅助会话：置顶
      await newSideChat(page);
      await waitFor(
        async () => (await page.locator(".cm-content").count()) >= 2,
        "side chat composer",
        30_000,
        200,
      );
      await typeInto(page, await pickComposer(page, "side"), SIDE_PROMPT);
      await waitFor(() => containsText(page, SIDE_REPLY), "side chat reply", 90_000, 300);
      await waitFor(() => containsText(page, SIDE_TITLE), "side chat title", 60_000, 300);
      assert(
        (await sidebarRow(page, SIDE_TITLE).count()) === 0,
        "置顶前：辅助会话不应出现在侧栏",
      );
      const mainList0 = await piRequest(page, { type: "list_sessions" });
      assert(
        !mainList0.sessions.some((s) => s.name === SIDE_TITLE),
        "置顶前：辅助会话不应在主 list_sessions 里",
      );
      const sideList1 = await piRequest(page, { type: "list_sessions", includeSide: true });
      const asSide = sideList1.sessions.find((s) => s.name === SIDE_TITLE);
      assert(
        asSide && asSide.kind === "side_chat" && asSide.parentSessionId === parentId,
        `置顶前：应为父会话名下的 side_chat：${JSON.stringify(asSide)}`,
      );
      const pinnedId = asSide.sessionId;
      await shot(page, "side-chat-before-pin");

      pin = await openSideChatMenu(page);
      assert(!(await isDisabled(pin)), "有内容的辅助会话：「置顶到侧边栏」应可用");
      await pin.click();
      await waitForMainView(page, [SIDE_PROMPT, SIDE_REPLY], "promoted conversation in main view");
      const textAfterPin = await bodyText(page);
      assert(
        !textAfterPin.includes(PARENT_PROMPT),
        "置顶后：主视图不应显示继承来的父会话历史",
      );
      await waitFor(
        async () => (await sidebarRow(page, SIDE_TITLE).count()) > 0,
        "promoted conversation in sidebar",
        15_000,
        300,
      );
      assert(
        (await sidebarRow(page, SIDE_TITLE)
          .first()
          .locator('[data-slot="aui_thread-list-item-pinned"]')
          .count()) > 0,
        "置顶后：会话应在侧栏置顶区",
      );
      const mainList1 = await piRequest(page, { type: "list_sessions" });
      const promoted = mainList1.sessions.find((s) => s.sessionId === pinnedId);
      assert(promoted, "置顶后：会话应进主 list_sessions");
      assert(promoted.kind === undefined, `置顶后：kind 应为空：${JSON.stringify(promoted)}`);
      const sideList2 = await piRequest(page, { type: "list_sessions", includeSide: true });
      assert(
        !sideList2.sessions.some((s) => s.sessionId === pinnedId && s.kind === "side_chat"),
        "置顶后：includeSide 列表不应再把它当辅助会话",
      );
      await shot(page, "after-pin");
      pass("2 有内容辅助会话置顶");

      // ---- 3. 提升后在主视图继续对话；plan 档不再被拒
      const repliesBefore = await countText(page, SIDE_REPLY);
      await typeInto(page, await pickComposer(page, "main"), SIDE_PROMPT_AFTER);
      await waitFor(
        async () => (await countText(page, SIDE_REPLY)) > repliesBefore,
        "reply after pin in main view",
        90_000,
        300,
      );
      const modeRes = await piRequest(page, {
        type: "set_mode",
        threadId: pinnedId,
        sessionId: pinnedId,
        mode: "plan",
      });
      assert(
        modeRes.type === "mode_changed",
        `置顶后：set_mode plan 应成功：${JSON.stringify(modeRes)}`,
      );
      await piRequest(page, {
        type: "set_mode",
        threadId: pinnedId,
        sessionId: pinnedId,
        mode: "agent",
      });
      await shot(page, "continue-after-pin");
      pass("3 提升后继续对话 + plan 档");

      // ---- 回到父对话：找回列表不再有它
      await sidebarRow(page, PARENT_TITLE).first().click();
      await waitFor(() => containsText(page, PARENT_PROMPT), "back on parent conversation", 30_000, 300);
      await newTabButton(page).click();
      await sleep(600);
      const menuText = await page.evaluate(() =>
        Array.from(document.querySelectorAll('[role="menu"]'))
          .map((m) => m.innerText)
          .join("\n"),
      );
      assert(
        !menuText.includes(SIDE_TITLE),
        `父会话的辅助会话找回列表不应再有已置顶的会话：\n${menuText}`,
      );
      await shot(page, "parent-auxiliary-list");
      await page.keyboard.press("Escape");
      await sleep(300);
      pass("3b 父会话找回列表不再有它");

      // ---- 4. 审批卡挂起时可以提升：卡带到主视图，在主视图收尾
      await newSideChat(page);
      await waitFor(
        async () => (await page.locator(".cm-content").count()) >= 2,
        "side chat composer (approval case)",
        30_000,
        200,
      );
      await typeInto(page, await pickComposer(page, "side"), SIDE_PROMPT_APPROVAL);
      const approveButton = page.getByRole("button", { name: /^批准$|仅这一次/ }).first();
      await waitFor(
        async () => (await approveButton.count()) > 0,
        "approval card in side chat",
        60_000,
        200,
      );
      await shot(page, "approval-pending-in-side");
      // 这一场走标签右键菜单（另一条入口；面板「⋯」菜单已在第 2 场覆盖）：
      // 标签胶囊 = 关闭键的父节点，右键弹上下文菜单
      const chip = page.locator('button[aria-label="关闭标签"]').first().locator("..");
      await chip.click({ button: "right" });
      const pinFromContextMenu = page.getByRole("menuitem", { name: "置顶到侧边栏" });
      await waitFor(
        async () => (await pinFromContextMenu.count()) > 0,
        "pin item in tab context menu",
        5_000,
        100,
      );
      assert(
        !(await isDisabled(pinFromContextMenu)),
        "审批挂起时：标签右键菜单的「置顶到侧边栏」应可用",
      );
      await pinFromContextMenu.click();
      await waitForMainView(page, [SIDE_PROMPT_APPROVAL], "approval conversation in main view");
      await waitFor(
        async () => (await approveButton.count()) > 0,
        "approval card carried over to main view",
        15_000,
        300,
      );
      await shot(page, "approval-card-in-main");
      const repliesBeforeApproval = await countText(page, SIDE_REPLY);
      await page.getByRole("button", { name: "拒绝" }).first().click();
      await waitFor(
        async () => (await countText(page, SIDE_REPLY)) > repliesBeforeApproval,
        "turn finishes in main view after rejecting",
        90_000,
        300,
      );
      pass("4 审批挂起时提升，卡带到主视图");

      // ---- 5. 模型生成中拒绝提升
      await newSideChat(page);
      await waitFor(
        async () => (await page.locator(".cm-content").count()) >= 2,
        "side chat composer (slow case)",
        30_000,
        200,
      );
      await typeInto(page, await pickComposer(page, "side"), SIDE_PROMPT_SLOW);
      await sleep(2500); // 等首条用户消息落盘、慢流开始
      pin = await openSideChatMenu(page);
      assert(!(await isDisabled(pin)), "生成中：「置顶到侧边栏」菜单项本身应可用（由 sidecar 拒绝）");
      await pin.click();
      // 两条业务拒绝都翻成了用户能读懂的话（见 promoteErrorMessage）
      await waitFor(
        () => containsText(page, "置顶到侧边栏失败"),
        "busy toast",
        15_000,
        150,
      );
      await waitFor(() => containsText(page, "AI 正在回复"), "busy reason in Chinese", 5_000, 150);
      assert(
        (await sideChatMenuButton(page).count()) > 0,
        "生成中被拒绝：标签应保留",
      );
      await shot(page, "busy-rejected");
      const sideList3 = await piRequest(page, { type: "list_sessions", includeSide: true });
      const slowSide = sideList3.sessions.find(
        (s) => s.kind === "side_chat" && (s.firstMessage ?? "").includes("E2E_SLOW_RUN"),
      );
      assert(slowSide, `慢速辅助会话应仍为 side_chat：${JSON.stringify(sideList3.sessions)}`);
      // abort 在协议里是不回包的通知：走专门的 pi_abort 桥命令，用 pi_request
      // 等同 id 应答会一直挂到超时
      await page.evaluate(
        (threadId) => window.kovaHost.invoke("pi_abort", { threadId }),
        slowSide.sessionId,
      );
      // 等这一轮真正收尾（「已停止」分隔线出现），后面的删除断言才不受在飞轮影响
      await waitFor(() => containsText(page, "已停止"), "slow turn aborted", 30_000, 500);
      pass("5 生成中拒绝");

      // ---- 6. 父会话删除：已置顶的仍在，其余辅助会话级联
      const beforeDelete = await piRequest(page, { type: "list_sessions", includeSide: true });
      const promotedIds = beforeDelete.sessions
        .filter((s) => s.name === SIDE_TITLE && s.kind !== "side_chat")
        .map((s) => s.sessionId);
      assert(promotedIds.length === 2, `应有两场已置顶的会话：${JSON.stringify(promotedIds)}`);
      assert(
        beforeDelete.sessions.some((s) => s.kind === "side_chat" && s.parentSessionId === parentId),
        "删除前：父会话名下应还有未置顶的辅助会话（用例前提）",
      );
      await piRequest(page, { type: "delete_session", sessionId: parentId });
      const afterDelete = await piRequest(page, { type: "list_sessions", includeSide: true });
      for (const id of promotedIds) {
        assert(
          afterDelete.sessions.some((s) => s.sessionId === id),
          `父会话删除后：已置顶的会话 ${id} 应仍在`,
        );
        const summary = await piRequest(page, { type: "session_summary", sessionId: id });
        assert(summary.summary, `父会话删除后：session_summary(${id}) 应仍有摘要`);
      }
      assert(
        !afterDelete.sessions.some((s) => s.kind === "side_chat" && s.parentSessionId === parentId),
        "父会话删除后：其余辅助会话应随父会话级联删除",
      );
      pass("6 父会话删除：已置顶的保留，其余级联");

      // ---- 7~10. 辅助会话的其余管理动作：重命名 / 归档 / 恢复 / 永久删除
      //      （父会话用当前这条已置顶的会话——顺带覆盖「已置顶的会话再开辅助会话」）
      const sideSessions = async () =>
        (await piRequest(page, { type: "list_sessions", includeSide: true })).sessions;
      const newTabMenuText = async () => {
        await openPanel(page);
        await newTabButton(page).click();
        await sleep(600);
        const text = await page.evaluate(() =>
          Array.from(document.querySelectorAll('[role="menu"]'))
            .map((m) => m.innerText)
            .join("\n"),
        );
        await page.keyboard.press("Escape");
        await sleep(300);
        return text;
      };

      // 7. 重命名：面板「⋯」菜单 → 弹窗 → 标签标题与索引标题同步
      await newSideChat(page);
      await waitFor(
        async () => (await page.locator(".cm-content").count()) >= 2,
        "side chat composer (rename case)",
        30_000,
        200,
      );
      const repliesBeforeRename = await countText(page, SIDE_REPLY);
      await typeInto(page, await pickComposer(page, "side"), SIDE_PROMPT);
      await waitFor(
        async () => (await countText(page, SIDE_REPLY)) > repliesBeforeRename,
        "side chat reply (rename case)",
        90_000,
        300,
      );
      await sideChatMenuButton(page).click();
      const renameItem = page.getByRole("menuitem", { name: "重命名" });
      await waitFor(async () => (await renameItem.count()) > 0, "rename menu item", 5_000, 100);
      await renameItem.click();
      const dialog = page.getByRole("dialog");
      await waitFor(async () => (await dialog.count()) > 0, "rename dialog", 5_000, 100);
      const renamedTo = "E2E 改名副屏";
      await dialog.locator("input").fill(renamedTo);
      await dialog.getByRole("button", { name: "确认" }).click();
      // 标签胶囊的 title 即展示标题
      await waitFor(
        async () => (await tabChip(page, renamedTo).count()) > 0,
        "tab title after rename",
        15_000,
        300,
      );
      const renamed = (await sideSessions()).find((s) => s.name === renamedTo);
      assert(
        renamed && renamed.kind === "side_chat",
        `重命名：索引标题应已更新且仍是辅助会话：${JSON.stringify(renamed)}`,
      );
      const managedId = renamed.sessionId;
      await shot(page, "renamed");
      pass("7 重命名");

      // 8. 归档：标签关闭；只出现在「新标签页 → 已归档」，不在找回列表
      //    （第 5 场那个被拒绝的辅助会话标签还开着：只断言本条标签的胶囊消失）
      const archiveItem = page.getByRole("menuitem", { name: "归档聊天" });
      await openSideChatMenu(page);
      await archiveItem.click();
      await waitFor(
        async () => (await tabChip(page, renamedTo).count()) === 0,
        "tab closed after archive",
        15_000,
        200,
      );
      const archivedRow = (await sideSessions()).find((s) => s.sessionId === managedId);
      assert(
        archivedRow?.archived === true && archivedRow.kind === "side_chat",
        `归档：应为已归档的辅助会话：${JSON.stringify(archivedRow)}`,
      );
      const archivedMenu = await newTabMenuText();
      assert(
        archivedMenu.includes("已归档") && archivedMenu.includes(renamedTo),
        `归档：应出现在「已归档」分组：\n${archivedMenu}`,
      );
      assert(
        archivedMenu.split(renamedTo).length - 1 === 1,
        `归档：不应同时出现在找回列表：\n${archivedMenu}`,
      );
      await shot(page, "archived-group");
      pass("8 归档");

      // 9. 恢复：从「已归档」点回去，标签重开、内容还在
      await openPanel(page);
      await newTabButton(page).click();
      const restoreItem = page
        .getByRole("menuitem", { name: new RegExp(renamedTo) })
        .filter({ hasText: "恢复" })
        .first();
      await waitFor(async () => (await restoreItem.count()) > 0, "restore menu item", 5_000, 100);
      await restoreItem.click();
      await waitFor(
        async () => (await tabChip(page, renamedTo).count()) > 0,
        "tab reopened after restore",
        30_000,
        300,
      );
      // 后面的「⋯」菜单作用于激活标签：显式点一下它的胶囊，确保落在这一条上
      await tabChip(page, renamedTo).first().click();
      await sleep(300);
      const restoredRow = (await sideSessions()).find((s) => s.sessionId === managedId);
      assert(
        restoredRow?.archived === false,
        `恢复：应已取消归档：${JSON.stringify(restoredRow)}`,
      );
      await waitFor(() => containsText(page, SIDE_PROMPT), "restored side chat content", 15_000, 300);
      pass("9 恢复");

      // 10. 永久删除：确认弹窗 → 标签关闭、索引行与转录文件都没了
      const deleteItem = page.getByRole("menuitem", { name: "永久删除" });
      await openSideChatMenu(page);
      await deleteItem.click();
      const confirmDelete = page.getByRole("button", { name: "永久删除" });
      await waitFor(
        async () => (await confirmDelete.count()) > 0,
        "delete confirm dialog",
        5_000,
        100,
      );
      await shot(page, "delete-confirm");
      await confirmDelete.first().click();
      await waitFor(
        async () => (await tabChip(page, renamedTo).count()) === 0,
        "tab closed after delete",
        15_000,
        200,
      );
      assert(
        !(await sideSessions()).some((s) => s.sessionId === managedId),
        "永久删除：索引行应已删除",
      );
      assert(
        !existsSync(join(dataDir, "sessions", `${managedId}.jsonl`)),
        "永久删除：转录文件应已删除",
      );
      pass("10 永久删除");

      // 11. 归档时这一轮还在跑：关标签的 abort 收尾 persist 不能把它复活
      //     （session_touch 的辅助会话守卫，这里是真实 Electron 宿主的那份 SQL）
      const chipsBeforeSlow = await tabChipCount(page);
      await newSideChat(page);
      await waitFor(
        async () => (await page.locator(".cm-content").count()) >= 2,
        "side chat composer (archive-while-running case)",
        30_000,
        200,
      );
      // 新标签激活后即「最后一个辅助会话胶囊」——按胶囊上的关闭按钮定位菜单
      const slowChip = page.locator(
        'div[role="button"]:has(button[aria-label="关闭标签"])',
      ).last();
      const slowTabTitle = await slowChip.getAttribute("title");
      await typeInto(page, await pickComposer(page, "side"), SIDE_PROMPT_SLOW);
      await sleep(2500);
      await openSideChatMenu(page);
      await archiveItem.click();
      await waitFor(
        async () =>
          (await tabChipCount(page)) === chipsBeforeSlow &&
          (await tabChip(page, slowTabTitle).count()) === 0,
        "tab closed after archive (running)",
        15_000,
        200,
      );
      await sleep(3000); // 等 abort 收尾的 persist 落盘
      const runningArchived = (await sideSessions()).find((s) =>
        (s.firstMessage ?? "").includes("E2E_SLOW_RUN"),
      );
      assert(
        runningArchived && runningArchived.archived === true,
        `归档时在跑：收尾 persist 不能把它复活：${JSON.stringify(runningArchived)}`,
      );
      pass("11 归档时在跑不被复活");
    } catch (error) {
      await shot(page, "failure");
      const text = await page.evaluate(() => document.body.innerText).catch(() => "");
      console.error(`[e2e] failure screenshot dir: ${shotsDir}`);
      console.error(`[e2e] body (tail):\n${text.slice(-3000)}`);
      throw error;
    }

    assert(
      consoleErrors.length === 0,
      `renderer errors: ${consoleErrors.join(" | ")}`,
    );
    writeFileSync(
      join(dataDir, "result.json"),
      JSON.stringify({ ok: true, steps, shotsDir, consoleErrors }, null, 2),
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

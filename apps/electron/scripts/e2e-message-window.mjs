#!/usr/bin/env node
/**
 * 窗口挂载完整性 E2E：验证「只挂最近 N 轮 + 历史分帧补挂」不会漏渲染、不会
 * 短暂丢消息、切换不残留旧会话内容。
 *
 *   node apps/electron/scripts/e2e-message-window.mjs
 *   或 bun run --filter kova-electron-main e2e:message-window
 *
 * 断言（对应用户最担心的四类风险）：
 *  1. 收敛：补挂结束后渲染出的 user 消息 id 集合 == 种子全量（200 条，不多不少）
 *  2. 单调：补挂期间 100ms 采样，已见 id 只增不减，任一消失即失败
 *  3. 补挂中滚动：边滚边上补，id 集合仍单调且最终收敛
 *  4. 切换残留：切到会话 1 后正文不出现会话 2 的末轮内容
 *  5. 补挂中流式：新发的 prompt 立即挂载，历史随后仍收敛
 *  6. 查找跳转：Cmd/Ctrl+F 跳到窗口外消息后目标进入 DOM 与视口
 *  7. 编辑态：进入/退出编辑不改变已挂载的 user 消息数量
 *  8. 窄窗：刻度隐藏后消息窗口行为不变
 *
 * 前置：playwright-core、electron、bun；渲染层复用已在跑的 next dev。
 * 与 preview-rail 一样必须同时设 KOVA_DATA_DIR 与 KOVA_CREDENTIALS_FILE。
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
const devPort = Number(process.env.KOVA_E2E_PORT ?? 3107);
let devUrl = process.env.KOVA_DEV_URL ?? `http://localhost:${devPort}`;
const keep = process.env.KEEP === "1";
const ROUNDS = 200;
const SESSION_COUNT = 3;
/** 200 轮 = 200 条 user（seq 为偶数 0..398） */
const EXPECTED_USERS = ROUNDS;
const WINDOW_SIZE = { width: 1600, height: 1000 };
const NARROW_SIZE = { width: 760, height: 900 };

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
const fail = (message) => {
  throw new Error(message);
};
const assert = (condition, message) => {
  if (!condition) fail(message);
};

const reachable = async (url = devUrl) => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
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
  nextProc = spawn(join(repo, "apps/desktop/node_modules/.bin/next"), ["dev", "-p", String(devPort)], {
    cwd: join(repo, "apps/desktop"),
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const lockedCandidates = new Set();
  const scan = (buf) => {
    for (const match of String(buf).matchAll(/http:\/\/localhost:(\d+)/g)) {
      lockedCandidates.add(`http://localhost:${match[1]}`);
    }
    process.stderr.write(buf);
  };
  nextProc.stdout?.on("data", scan);
  nextProc.stderr?.on("data", scan);
  for (let i = 0; i < 150; i += 1) {
    if (await reachable()) {
      console.log("[e2e] next dev ready");
      return;
    }
    for (const candidate of lockedCandidates) {
      if (candidate === devUrl) continue;
      if (await reachable(candidate)) {
        devUrl = candidate;
        console.log(`[e2e] reuse existing same-dir dev server: ${devUrl}`);
        nextProc = null;
        return;
      }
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

async function waitFor(fn, label, timeoutMs = 60_000, intervalMs = 100) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const rowByTitle = (page, title) =>
  page.locator('[data-slot="aui_thread-list-item"]', { hasText: title }).first();

// 用 textContent 而不是 innerText：content-visibility:auto 会让屏外内容的
// innerText 变空，断言「末轮已渲染/无残留」会假阴性；textContent 始终包含
const bodyText = (page) => page.evaluate(() => document.body.textContent ?? "");
const userRowSelector = '[data-slot="aui_thread-viewport"] [data-slot="aui_user-message-root"]';

/** 已挂载的 user 消息 id（data-message-id 在消息根的祖先包装上） */
const collectUserIds = (page) =>
  page.evaluate((selector) => {
    const viewport = document.querySelector('[data-slot="aui_thread-viewport"]');
    if (!viewport) return [];
    const ids = [];
    for (const root of viewport.querySelectorAll(selector)) {
      const holder = root.closest("[data-message-id]");
      const id = holder?.getAttribute("data-message-id");
      if (id) ids.push(id);
    }
    return ids;
  }, userRowSelector);

const expectedUserIds = () =>
  new Set(Array.from({ length: EXPECTED_USERS }, (_, i) => `pi-msg:${i * 2}`));

async function openSession(page, title) {
  const groups = page.locator("[data-project-drop-id]");
  const groupCount = await groups.count();
  for (let i = 0; i < groupCount; i += 1) {
    const group = groups.nth(i);
    if ((await group.getAttribute("aria-expanded")) !== "true") {
      await group.click().catch(() => {});
      await sleep(250);
    }
  }
  const row = rowByTitle(page, title);
  await row.waitFor({ state: "visible", timeout: 30_000 });
  await row.click();
  await page
    .locator('[data-slot="aui_thread-viewport"]')
    .first()
    .waitFor({ state: "visible", timeout: 30_000 });
}

/** 等新线程上屏（末轮文本出现），此时旧线程 DOM 已被替换 */
async function waitThreadPainted(page, n) {
  const marker = `这是会话 ${n} 的第 ${ROUNDS} 段内容`;
  await waitFor(
    async () => (await bodyText(page)).includes(marker),
    `session ${n} painted`,
    30_000,
    50,
  );
}

/**
 * 采样补挂过程：每次 100ms 取一次已挂载的 user id，断言集合单调不减，
 * 直到收敛或超时。wheel=true 时同时向上滚，模拟「补挂中滚动」。
 */
async function sampleBackfill(
  page,
  label,
  { wheel = false, timeoutMs = 12_000, maxWheels = 400, targetUsers = EXPECTED_USERS } = {},
) {
  const started = Date.now();
  let prev = new Set();
  let samples = 0;
  let convergedMs = 0;
  let disappeared = null;
  let wheels = 0;
  while (Date.now() - started < timeoutMs) {
    const ids = await collectUserIds(page);
    const current = new Set(ids);
    if (ids.length !== current.size) {
      fail(`${label}: 同一 id 出现多次（${ids.length} 行 / ${current.size} 个 id）`);
    }
    for (const id of prev) {
      if (!current.has(id)) {
        disappeared = id;
        break;
      }
    }
    if (disappeared) {
      const seqs = Array.from(current)
        .map((id) => Number(/^pi-msg:(\d+)$/.exec(id)?.[1] ?? NaN))
        .filter((v) => Number.isFinite(v));
      fail(
        `${label}: 已挂载消息 ${disappeared} 在补挂过程中消失` +
          `（${prev.size} → ${current.size}，范围 ${Math.min(...seqs)}..${Math.max(...seqs)}，第 ${samples} 次采样）`,
      );
    }
    prev = current;
    samples += 1;
    if (current.size >= targetUsers) {
      convergedMs = Date.now() - started;
      break;
    }
    if (wheel && wheels < maxWheels && current.size > 0) {
      const point = await page.evaluate(() => {
        const el = document.querySelector('[data-slot="aui_thread-viewport"]');
        const rect = el?.getBoundingClientRect();
        return rect
          ? { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
          : null;
      });
      if (point) {
        await page.mouse.move(point.x, point.y);
        // 每拍两下滚轮：先补本地已加载窗口，到顶后再触发服务端上翻一页
        await page.mouse.wheel(0, -1200);
        await page.mouse.wheel(0, -1200);
        wheels += 2;
      }
    }
    await sleep(wheel ? 60 : 100);
  }
  const ids = new Set(await collectUserIds(page));
  return { ids, samples, wheels, convergedMs };
}

async function main() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) fail("bun not found as an absolute path (set BUN_BIN)");
  ensureElectronMain();
  await ensureDevServer();

  const mock = await startMockOpenAI({ log: (line) => console.log(line) });
  console.log(`[e2e] mock OpenAI: ${mock.baseUrl}`);

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-message-window-"));
  const shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  execFileSync(bunBin, [join(scriptDir, "e2e-preview-rail-seed.ts"), dataDir, mock.baseUrl], {
    stdio: "inherit",
  });

  let app;
  const consoleErrors = [];
  const result = { ok: false };
  try {
    app = await _electron.launch({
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
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300));
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`));
    await page.waitForLoadState("domcontentloaded");
    await sleep(1500);

    await app.evaluate(({ BrowserWindow }, size) => {
      BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height);
    }, WINDOW_SIZE);

    // 隔离库 localStorage 为空：跳过引导、固定中文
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

    const expected = expectedUserIds();

    // 1) 首次打开：收敛后 id 集合必须与种子全量一致
    await openSession(page, "E2E 长会话 1");
    await waitThreadPainted(page, 1);
    // 新语义：首屏只挂最近窗口 + 服务端尾窗（48 行按轮对齐），不再一次挂 200 轮；
    // 往上滚轮按需先补本地轮窗口，再逐页拉服务端旧页，直到全量历史挂回。
    const initialUsers = await collectUserIds(page);
    assert(
      initialUsers.length >= 1 && initialUsers.length <= 48,
      `首屏应只挂最近窗口，实际挂载 ${initialUsers.length} 条 user`,
    );
    const first = await sampleBackfill(page, "首次打开", { wheel: true, timeoutMs: 25_000 });
    const firstIds = Array.from(first.ids);
    const missing = Array.from(expected).filter((id) => !first.ids.has(id));
    const extra = firstIds.filter((id) => !expected.has(id));
    assert(
      first.ids.size === EXPECTED_USERS && missing.length === 0 && extra.length === 0,
      `首次打开（滚轮上翻）未收敛：${first.ids.size}/${EXPECTED_USERS}，缺 ${missing.length}，多 ${extra.length}（示例 ${(missing[0] ?? extra[0] ?? "无")}）`,
    );
    assert(
      first.convergedMs > 0 && first.convergedMs <= 20_000,
      `补挂收敛耗时 ${first.convergedMs}ms（dev 构建阈值 20000ms）`,
    );

    // 2) 切换 + 补挂单调性：切到会话 2 再切回会话 1，采样整个补挂过程
    await openSession(page, "E2E 长会话 2");
    await waitThreadPainted(page, 2);
    await sampleBackfill(page, "会话 2 首次补挂", { wheel: true, timeoutMs: 25_000 });
    const text2 = await bodyText(page);
    assert(text2.includes("这是会话 2 的第 200 段内容"), "会话 2 未渲染末轮");
    assert(!text2.includes("这是会话 1 的第 200 段内容"), "会话 2 残留了会话 1 的内容");

    await openSession(page, "E2E 长会话 1");
    await waitThreadPainted(page, 1);
    const back = await sampleBackfill(page, "回到会话 1", { wheel: true, timeoutMs: 25_000 });
    assert(back.ids.size === EXPECTED_USERS, `回到会话 1 未收敛：${back.ids.size}/${EXPECTED_USERS}`);
    const text1 = await bodyText(page);
    assert(!text1.includes("这是会话 2 的第 200 段内容"), "切回会话 1 后仍残留会话 2 的内容");

    // 3) 补挂中滚动：切到会话 3 后立刻一边上滚一边采样
    await openSession(page, "E2E 长会话 3");
    await waitThreadPainted(page, 3);
    const scrolled = await sampleBackfill(page, "补挂中滚动", { wheel: true, timeoutMs: 25_000 });
    assert(
      scrolled.ids.size === EXPECTED_USERS,
      `补挂中滚动后未收敛：${scrolled.ids.size}/${EXPECTED_USERS}`,
    );

    // 4) 查找跳转到窗口外消息（第 1 轮大概率不在初始窗口）
    await openSession(page, "E2E 长会话 1");
    await waitThreadPainted(page, 1);
    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.press(`${modifier}+f`);
    await waitFor(
      async () => (await page.locator('[data-slot="aui_thread-find"]').count()) > 0,
      "find bar open",
      5_000,
    );
    await page.keyboard.type("第 1 轮：请继续第 1 个长会话的讨论", { delay: 8 });
    // 命中列表是节流构建的：等一拍再 Enter，否则可能作用在 0 条命中上
    await sleep(600);
    await page.keyboard.press("Enter");
    const target = page.locator('[data-message-id="pi-msg:0"]').first();
    await waitFor(async () => (await target.count()) > 0, "pi-msg:0 mounted by find", 5_000);
    const targetScrollRect = () =>
      target.evaluate((el) => {
        const viewport = document.querySelector('[data-slot="aui_thread-viewport"]');
        if (!viewport) return null;
        const r = el.getBoundingClientRect();
        const v = viewport.getBoundingClientRect();
        return {
          inViewport: r.bottom > v.top && r.top < v.bottom,
          top: Math.round(r.top - v.top),
          bottom: Math.round(r.bottom - v.top),
          height: Math.round(v.height),
        };
      });
    // 跳转可能带平滑滚动：给定位留出时间，超时再报，附上目标与视口的相对位置
    await waitFor(
      async () => (await targetScrollRect())?.inViewport === true,
      "find target scrolled into viewport",
      4_000,
    ).catch(async (error) => {
      fail(`${error.message}；目标位置 ${JSON.stringify(await targetScrollRect())}`);
    });
    await page.keyboard.press("Escape");

    // 5) 编辑态：进入/退出编辑不改变已挂载 user 消息数量
    const beforeEditCount = (await collectUserIds(page)).length;
    const lastUser = page.locator(userRowSelector).last();
    await lastUser.scrollIntoViewIfNeeded();
    await lastUser.hover();
    const editButton = page.locator(".aui-user-action-edit").last();
    await editButton.waitFor({ state: "visible", timeout: 5_000 });
    await editButton.click();
    // 用编辑输入框做判据：外层 aui_edit-composer-wrapper 的 slot 名与 assistant 根重名
    const editComposer = page.locator(".aui-edit-composer-input");
    await editComposer.waitFor({ state: "visible", timeout: 5_000 });
    await page.keyboard.press("Escape");
    await editComposer.waitFor({ state: "hidden", timeout: 5_000 });
    const afterEditCount = (await collectUserIds(page)).length;
    assert(
      afterEditCount === beforeEditCount,
      `编辑进出改变了已挂载消息数：${beforeEditCount} → ${afterEditCount}`,
    );

    // 6) 补挂中流式：切到会话 2 立刻发慢速流式，新消息必须马上在 DOM
    await openSession(page, "E2E 长会话 2");
    await waitThreadPainted(page, 2);
    const composer = page.locator(".cm-content").last();
    await composer.waitFor({ state: "visible", timeout: 20_000 });
    await composer.click();
    await sleep(150);
    await page.keyboard.type("E2E_SLOW_RUN 窗口挂载流式", { delay: 8 });
    await sleep(250);
    await page.keyboard.press("Enter");
    await waitFor(
      async () => (await bodyText(page)).includes("窗口挂载流式"),
      "optimistic user message visible",
      10_000,
    );
    await waitFor(
      async () => (await bodyText(page)).includes("chunk"),
      "streaming chunks",
      30_000,
    );
    const streamed = await sampleBackfill(page, "补挂中流式", {
      wheel: true,
      timeoutMs: 30_000,
      // 新 prompt 的 user 也计入已挂载 user：201 条（200 种子 + 本轮新消息）
      targetUsers: EXPECTED_USERS + 1,
    });
    // 新 prompt 让 user 总数变成 201：不能按数量判收敛，必须等 200 条种子全部回来
    await waitFor(
      async () => {
        const ids = new Set(await collectUserIds(page));
        return Array.from(expected).every((id) => ids.has(id));
      },
      "seed history restored during streaming",
      12_000,
    ).catch(() => {
      fail(`流式期间历史 user 消息未全部恢复（当前 ${streamed.ids.size} 条 user）`);
    });

    // 7) 窄窗：刻度隐藏，但消息集合不变
    const beforeNarrow = new Set(await collectUserIds(page));
    await app.evaluate(({ BrowserWindow }, size) => {
      BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height);
    }, NARROW_SIZE);
    await sleep(800);
    const railInNarrow = await page.locator('[data-slot="preview-rail-item"]').count();
    assert(railInNarrow === 0, `窄窗下刻度条未隐藏（${railInNarrow} 项）`);
    const afterNarrow = new Set(await collectUserIds(page));
    assert(
      afterNarrow.size === beforeNarrow.size,
      `窄窗改变了已挂载消息数：${beforeNarrow.size} → ${afterNarrow.size}`,
    );
    await app.evaluate(({ BrowserWindow }, size) => {
      BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height);
    }, WINDOW_SIZE);

    // 8) 新会话首条：Cmd/Ctrl+N 开新草稿，首条消息必须立即挂载
    await page.keyboard.press(`${modifier}+n`);
    await sleep(600);
    const freshComposer = page.locator(".cm-content").last();
    await freshComposer.waitFor({ state: "visible", timeout: 10_000 });
    await freshComposer.click();
    await page.keyboard.type("新会话首条 E2E", { delay: 8 });
    await sleep(200);
    await page.keyboard.press("Enter");
    await waitFor(
      async () => (await bodyText(page)).includes("新会话首条 E2E"),
      "new chat first message",
      10_000,
    );
    const freshUsers = (await collectUserIds(page)).length;
    assert(freshUsers === 1, `新会话首条挂载了 ${freshUsers} 条 user 消息（期望 1）`);

    // 9) 深链定位：走 app:open-session（通知点击同款入口），带 seq 定位到第 1 轮
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("app:open-session", {
          detail: { sessionId: "e2e-preview-rail-1", seq: 0, query: "第 1 轮" },
        }),
      );
    });
    await waitThreadPainted(page, 1);
    const deepTarget = page.locator('[data-message-id="pi-msg:0"]').first();
    await waitFor(async () => (await deepTarget.count()) > 0, "deep link mounted pi-msg:0", 15_000);
    const deepInViewport = () =>
      deepTarget.evaluate((el) => {
        const viewport = document.querySelector('[data-slot="aui_thread-viewport"]');
        if (!viewport) return false;
        const r = el.getBoundingClientRect();
        const v = viewport.getBoundingClientRect();
        return r.bottom > v.top && r.top < v.bottom;
      });
    await waitFor(deepInViewport, "deep link scrolled to pi-msg:0", 8_000).catch(async (error) => {
      const dump = await page.evaluate((sel) => {
        const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
        const el = document.querySelector('[data-message-id="pi-msg:0"]');
        const vr = vp?.getBoundingClientRect();
        const er = el?.getBoundingClientRect();
        return {
          scrollTop: vp?.scrollTop,
          scrollHeight: vp?.scrollHeight,
          clientHeight: vp?.clientHeight,
          viewport: vr ? { top: Math.round(vr.top), bottom: Math.round(vr.bottom) } : null,
          target: er ? { top: Math.round(er.top), bottom: Math.round(er.bottom) } : null,
          mounted: document.querySelectorAll('[data-message-id]').length,
          userMounted: document.querySelectorAll(sel).length,
        };
      }, userRowSelector);
      fail(`${error.message}；${JSON.stringify(dump)}`);
    });
    // 深链触发的全量挂载必须把整段历史挂回来
    await waitFor(
      async () => {
        const ids = new Set(await collectUserIds(page));
        return Array.from(expected).every((id) => ids.has(id));
      },
      "deep link revealed full history",
      10_000,
    );

    // 10) 手动压缩：改短历史后窗口要全挂，不能只剩一轮
    let compaction = "skipped";
    let compactionDump = "";
    const contextChip = page.locator('[data-slot="aui-composer-context"]').first();
    if ((await contextChip.count()) > 0) {
      await contextChip.click();
      // 弹层默认折叠：先展开「上下文详情」，压缩按钮在展开后的页脚
      const expander = page.getByRole("button", { name: "展开上下文详情" }).first();
      await expander
        .waitFor({ state: "visible", timeout: 8_000 })
        .then(() => expander.click())
        .catch(() => {});
      const compactButton = page.getByRole("button", { name: "立即压缩" }).first();
      // 弹层内容依赖 sidecar 现算的上下文读数：mock 环境下可能一直不出现，
      // 这时记录弹层内容后跳过（不把环境限制判成窗口缺陷）
      await compactButton
        .waitFor({ state: "visible", timeout: 8_000 })
        .catch(async () => {
          compactionDump = await page.evaluate(() => {
            const popover = document.querySelector('[data-radix-popper-content-wrapper]');
            return (popover?.innerText ?? document.body.innerText).slice(-400);
          });
        });
      if ((await compactButton.count()) > 0 && (await compactButton.isVisible())) {
        await compactButton.click();
        await waitFor(
          async () => {
            const text = await bodyText(page);
            return (
              text.includes("上下文已压缩") ||
              text.includes("上下文已重置为新窗口") ||
              text.includes("压缩失败")
            );
          },
          "manual compaction finished",
          180_000,
          500,
        );
        const afterCompactText = await bodyText(page);
        compaction = afterCompactText.includes("上下文已压缩")
          ? "summarized"
          : afterCompactText.includes("压缩失败")
            ? "failed-env"
            : "reset-window";
        if (compaction === "failed-env") {
          // 记下 toast 里的失败原因（toast 不一定在 body 末尾，按关键词截取）
          const at = afterCompactText.indexOf("压缩失败");
          compactionDump =
            at >= 0 ? afterCompactText.slice(at, at + 240) : afterCompactText.slice(-300);
        }
        // 压缩会改写历史：只要求窗口非空、没有残留空窗，不要求条数不变
        const compactedUsers = await collectUserIds(page);
        assert(
          compactedUsers.length > 0 || compaction === "failed-env",
          `压缩后窗口为空（${compaction}）`,
        );
      } else {
        compaction = "ui-missing";
      }
      await page.keyboard.press("Escape");
    }

    // 11) 重发截断：编辑第 1 轮并提交，历史被截短后不能出现空窗/残留
    await openSession(page, "E2E 长会话 3");
    await waitThreadPainted(page, 3);
    await sampleBackfill(page, "截断前收敛", { wheel: true, timeoutMs: 25_000 });
    const firstUser = page.locator(userRowSelector).first();
    await firstUser.scrollIntoViewIfNeeded();
    await firstUser.hover();
    const firstEditButton = page.locator(".aui-user-action-edit").first();
    await firstEditButton.waitFor({ state: "visible", timeout: 5_000 });
    await firstEditButton.click();
    const truncateComposer = page.locator(".aui-edit-composer-input");
    await truncateComposer.waitFor({ state: "visible", timeout: 5_000 });
    await truncateComposer.click();
    await page.keyboard.press(`${modifier}+a`);
    await page.keyboard.type("截断后的第一轮 E2E", { delay: 8 });
    await sleep(200);
    await page.keyboard.press("Enter");
    await waitFor(
      async () => (await bodyText(page)).includes("截断后的第一轮 E2E"),
      "truncated turn visible",
      15_000,
    );
    await sleep(2500);
    const truncatedText = await bodyText(page);
    assert(
      !truncatedText.includes("这是会话 3 的第 200 段内容"),
      "截断后仍渲染被截掉的末轮内容",
    );
    const truncatedUsers = (await collectUserIds(page)).length;
    assert(
      truncatedUsers >= 1 && truncatedUsers <= 3,
      `截断后挂载了 ${truncatedUsers} 条 user 消息（期望 1~3）`,
    );

    const pageErrors = consoleErrors.filter((line) => line.startsWith("pageerror:"));
    const msgWindowWarnings = consoleErrors.filter((line) => line.includes("[msg-window]"));
    Object.assign(result, {
      ok: true,
      convergedUsers: first.ids.size,
      convergedMs: first.convergedMs,
      backfillSamples: first.samples,
      scrolledWheels: scrolled.wheels,
      streamedUsers: streamed.ids.size,
      compaction,
      compactionDump,
      truncatedUsers,
      pageErrors,
      msgWindowWarnings,
    });
    if (pageErrors.length > 0 || msgWindowWarnings.length > 0) {
      result.ok = false;
      result.failures = [
        ...pageErrors.map((line) => `pageerror: ${line}`),
        ...msgWindowWarnings.map((line) => `窗口审计告警: ${line}`),
      ];
    }
  } finally {
    await app?.close().catch(() => {});
    stopDevServer();
    await new Promise((resolveClose) => mock.server.close(resolveClose));
    writeFileSync("/tmp/kova-message-window-e2e.json", JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    if (!keep) rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("[e2e] FAIL:", error?.stack || String(error));
  rmSync("/tmp/kova-message-window-e2e.json", { force: true });
  process.exit(1);
});

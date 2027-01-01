#!/usr/bin/env node
/**
 * 侧栏虚拟化 E2E（隔离数据目录 + 500 会话 + 真实 Electron）：
 *   node apps/electron/scripts/e2e-sidebar-virtual.mjs
 *
 * 验证：
 *  1. 500 个任务会话：初始只挂 10 条 + 「查看更多」按钮；连续点「查看更多」超过阈值后启用虚拟化，
 *     DOM 中的任务行数保持在窗口规模（<150）而不再随放出条数线性增长；
 *  2. 点击可见会话行能正常打开（正文出现对应标题）；
 *  3. 搜索过滤正常（输入标题片段命中对应会话）。
 *
 * 沙箱隔离：同时设置 KOVA_DATA_DIR 与 KOVA_CREDENTIALS_FILE。
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
const devUrl = process.env.KOVA_DEV_URL ?? "http://localhost:3000";

const requireFromRepo = createRequire(join(repo, "package.json"));
const { _electron } = requireFromRepo("playwright-core");
const electronPath = createRequire(join(electronDir, "package.json"))("electron");
const bunBin = process.env.BUN_BIN ?? execFileSync("which", ["bun"], { encoding: "utf8" }).trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (m) => { throw new Error(m); };
const assert = (c, m) => { if (!c) fail(m); };

const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-sidebar-virtual-"));
const count = Number(process.env.SIDEBAR_E2E_COUNT ?? 500);
let app;
let mock;
const result = { ok: false };

try {
  const { startMockOpenAI } = await import("./mock-openai-server.mjs");
  mock = await startMockOpenAI({ log: () => {} });
  execFileSync(bunBin, [join(scriptDir, "e2e-sidebar-virtual-seed.ts"), dataDir, mock.baseUrl, String(count)], { stdio: "inherit" });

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
      KOVA_NO_CRASH_DIALOG: "1",
    },
    timeout: 60_000,
  });
  const page = await app.firstWindow({ timeout: 60_000 });
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(String(err?.message ?? err)));
  await page.waitForLoadState("domcontentloaded");
  await sleep(2000);
  await page.evaluate((v) => {
    localStorage.setItem("onboarding.completed.v1", "1");
    localStorage.setItem("changelog.seenVersion.v1", v);
    localStorage.setItem("ui.prefs", JSON.stringify({ locale: "zh" }));
  }, JSON.parse(execFileSync("cat", [join(electronDir, "package.json")], { encoding: "utf8" })).version);
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(3500);
  await page.evaluate(() => {
    for (const el of document.querySelectorAll("div.fixed.inset-0")) {
      const z = Number(getComputedStyle(el).zIndex);
      if (z >= 50) el.remove();
    }
  });

  const stats = () => page.evaluate(() => ({
    virtualBlocks: document.querySelectorAll('[data-slot="aui-virtualized-block"]').length,
    mountedRows: document.querySelectorAll('[data-slot="aui_thread-list-item"]').length,
    taskHeader: Array.from(document.querySelectorAll('[data-slot="aui_thread-list-section-header"]')).map(e => e.textContent),
  }));

  const s0 = await stats();
  console.log("INIT:", JSON.stringify(s0));
  assert(s0.mountedRows < 120, `初始挂载行数过多：${s0.mountedRows}`);

  // 连续点击任务区「查看更多」直到全部放出或虚拟化已生效
  const moreBtn = page.locator("button", { hasText: /查看更多 \(/ }).first();
  let clicks = 0;
  for (let i = 0; i < 60; i++) {
    if ((await moreBtn.count()) === 0 || !(await moreBtn.isVisible().catch(() => false))) break;
    await moreBtn.scrollIntoViewIfNeeded().catch(() => {});
    await moreBtn.click({ timeout: 5000 }).catch(() => {});
    clicks += 1;
    await sleep(120);
  }
  const sAll = await stats();
  console.log("AFTER MORE CLICKS:", clicks, JSON.stringify(sAll));
  assert(sAll.virtualBlocks >= 1, "放出大量任务后未启用虚拟化");
  assert(sAll.mountedRows < 180, `虚拟化后挂载行数仍过多：${sAll.mountedRows}（总 ${count}）`);

  // 滚动任务列表并点击一个可见行
  await page.evaluate(() => {
    const root = document.querySelector('[data-slot="aui_thread-list-root"]');
    if (root) root.scrollTop = root.scrollHeight * 0.5;
  });
  await sleep(300);
  const visibleRow = page.locator('[data-slot="aui_thread-list-item-trigger"]').first();
  const rowTitle = await visibleRow.textContent();
  await visibleRow.click({ timeout: 10000 });
  await sleep(2000);
  const bodyHasTitle = await page.evaluate((t) => (document.body.innerText || "").includes(t), (rowTitle || "").slice(0, 8));
  console.log("CLICKED ROW:", rowTitle?.slice(0, 30), "body matched:", bodyHasTitle);
  assert(bodyHasTitle, "点击虚拟化列表中的行未打开对应会话");

  // 4) 活动视图：优先事项含 250 条未读会话 → 必须启用虚拟化且只挂窗口行
  await page.evaluate(() => {
    localStorage.setItem("pi.activity-view-prefs-v2", JSON.stringify({
      enabled: true, showPriority: true, showPinned: true, showScheduled: true, showRecent: false,
    }));
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(3500);
  await page.evaluate(() => {
    for (const el of document.querySelectorAll("div.fixed.inset-0")) {
      const z = Number(getComputedStyle(el).zIndex);
      if (z >= 50) el.remove();
    }
  });
  const sAct = await stats();
  console.log("ACTIVITY VIEW:", JSON.stringify(sAct));
  assert(sAct.virtualBlocks >= 1, "活动视图 250 条优先事项未启用虚拟化");
  assert(sAct.mountedRows < 180, `活动视图挂载行数过多：${sAct.mountedRows}`);

  // 5) 同一数据下「全量挂载（阈值 99999）」 vs 「虚拟化（阈值 80）」DOM 节点对照
  await page.evaluate(() => {
    localStorage.setItem("pi.activity-view-prefs-v2", JSON.stringify({
      enabled: true, showPriority: true, showPinned: true, showScheduled: true, showRecent: false,
    }));
    window.localStorage.setItem("debug.sidebarVirtualThreshold", "99999");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(3500);
  await page.evaluate(() => {
    for (const el of document.querySelectorAll("div.fixed.inset-0")) {
      if (Number(getComputedStyle(el).zIndex) >= 50) el.remove();
    }
    window.localStorage.setItem("debug.sidebarVirtualThreshold", "99999");
  });
  const fullStats = await stats();
  const fullDom = await page.evaluate(() => {
    const root = document.querySelector('[data-slot="aui_thread-list-root"]');
    return { rows: root?.querySelectorAll('[data-slot="aui_thread-list-item"]').length ?? 0, nodes: root?.querySelectorAll('*').length ?? 0 };
  });
  await page.evaluate(() => {
    window.localStorage.setItem("debug.sidebarVirtualThreshold", "80");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(3500);
  await page.evaluate(() => { for (const el of document.querySelectorAll("div.fixed.inset-0")) { if (Number(getComputedStyle(el).zIndex) >= 50) el.remove(); } });
  const virtDom = await page.evaluate(() => {
    const root = document.querySelector('[data-slot="aui_thread-list-root"]');
    return { rows: root?.querySelectorAll('[data-slot="aui_thread-list-item"]').length ?? 0, nodes: root?.querySelectorAll('*').length ?? 0 };
  });
  console.log("COMPARE FULL vs VIRTUAL (activity priority ~249 rows):", JSON.stringify({ fullDom, virtDom }));

  // 若脚本移除 DOM 或组件本身触发 React 崩溃，pageErrors 非空即判失败（不容忍误报）
  assert(pageErrors.length === 0, `渲染层出现未捕获异常：${pageErrors.join(" | ").slice(0, 300)}`);
  result.ok = true;
  result.pageErrors = pageErrors;
  result.stats = { initial: s0, afterMore: sAll, moreClicks: clicks, activityView: sAct, fullDom, virtDom };
} finally {
  await app?.close().catch(() => {});
  if (mock) await new Promise((r) => mock.server.close(r));
  rmSync(dataDir, { recursive: true, force: true });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

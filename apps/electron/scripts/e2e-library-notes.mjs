#!/usr/bin/env node
/**
 * 资料库笔记 e2e（隔离数据目录 + 真实渲染层）：
 *   node apps/electron/scripts/e2e-library-notes.mjs
 *   或 bun run --filter kova-electron-main e2e:library-notes
 *
 * 覆盖：
 *  1. .knote 编辑时右侧「文档目录」出现并列出标题；点击标题后正文滚动、
 *     当前项目标高亮（锚点定位）；
 *  2. 文件树右键 →「创建副本」：磁盘出现「xxx 副本.knote」、内容与原文件
 *     一致、树里出现并选中新行；
 *  3. 聊天「+ → 引用资料库笔记…」弹窗只列 .md/.markdown/.knote，
 *     .svg/.txt 不出现（notesOnly）。
 *
 * 隔离性同 e2e-file-tree：mkdtemp 的 KOVA_DATA_DIR，资料库根在
 * <dataDir>/library；优先复用已在跑的 next dev，没有则自动拉起。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

/** 目录下最新文件 mtime（跳过 node_modules / 隐藏目录） */
function newestMtime(dir) {
  if (!existsSync(dir)) return 0;
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    newest = Math.max(
      newest,
      entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs,
    );
  }
  return newest;
}

function ensureElectronMain() {
  const out = join(electronDir, "dist", "main.cjs");
  const buildScript = join(electronDir, "scripts", "build.mjs");
  const newestSource = Math.max(
    newestMtime(join(electronDir, "main")),
    newestMtime(join(electronDir, "preload")),
    existsSync(buildScript) ? statSync(buildScript).mtimeMs : 0,
  );
  // 主进程源码比 dist 新时必须重建，否则 e2e 会拿旧 dist 测新代码
  if (existsSync(out) && statSync(out).mtimeMs >= newestSource) return;
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], {
    cwd: electronDir,
    stdio: "inherit",
  });
}

function checkPrereqs() {
  if (!existsSync(electronPath)) {
    throw new Error(`electron binary not found: ${electronPath}`);
  }
  if (!bunBin || !existsSync(bunBin)) {
    throw new Error("bun not found as an absolute path (set BUN_BIN)");
  }
  try {
    execFileSync(bunBin, ["--version"], { stdio: "ignore" });
  } catch {
    throw new Error(`bun is not executable: ${bunBin}`);
  }
}

/** 资料库一级页只展示清单里的 KB：种子 = `.knowledge-bases.json` + KB 文件夹 */
function seedLibrary(dataDir) {
  const root = join(dataDir, "library");
  const contentRoot = join(root, "知识库", "E2E");
  mkdirSync(contentRoot, { recursive: true });

  // 足够长的原生笔记：3 个正文标题 + 90 段正文，保证目录与滚动都有料
  const blocks = [
    { type: "h1", children: [{ text: "长笔记" }] },
    { type: "p", children: [{ text: "开篇" }] },
  ];
  const markdown = ["# 长笔记", "", "开篇", ""];
  for (let i = 0; i < 90; i += 1) {
    if (i === 30) {
      blocks.push({ type: "h2", children: [{ text: "第二节" }] });
      markdown.push("## 第二节", "");
    }
    if (i === 60) {
      blocks.push({ type: "h2", children: [{ text: "第三节" }] });
      markdown.push("## 第三节", "");
    }
    const text = `第 ${i} 段：${"内容".repeat(12)}`;
    blocks.push({ type: "p", children: [{ text }] });
    markdown.push(text, "");
  }
  const now = new Date(0).toISOString();
  writeFileSync(
    join(contentRoot, "长笔记.knote"),
    JSON.stringify(
      {
        format: "kova-note",
        version: 1,
        id: "e2e-native-note",
        title: "长笔记",
        tags: ["e2e"],
        createdAt: now,
        updatedAt: now,
        blocks,
        markdown: markdown.join("\n"),
      },
      null,
      2,
    ),
  );
  const mdParts = ["# Markdown 笔记", "", "开篇", ""];
  for (let i = 0; i < 70; i += 1) {
    if (i === 25) {
      mdParts.push("## 第二节", "");
    }
    if (i === 50) {
      mdParts.push("## 第三节", "");
    }
    mdParts.push(`第 ${i} 段：${"内容".repeat(12)}`, "");
  }
  writeFileSync(
    join(contentRoot, "Markdown 笔记.md"),
    mdParts.join("\n"),
  );
  writeFileSync(
    join(contentRoot, "图形.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>',
  );
  writeFileSync(join(contentRoot, "样本.txt"), "plain text\n");
  writeFileSync(
    join(root, ".knowledge-bases.json"),
    JSON.stringify(
      {
        version: 1,
        kbs: [
          {
            id: "kb-e2e",
            name: "E2E",
            folder: "知识库/E2E",
            scope: "user",
            workspaceIds: [],
            createdAt: now,
          },
        ],
      },
      null,
      2,
    ),
  );
  return contentRoot;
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
      localStorage.setItem(
        "ui.prefs",
        JSON.stringify({ ...prefs, locale: "zh" }),
      );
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
  await page.getByText("资料库", { exact: true }).first().click();
  await sleep(1200);
  const kbCard = page.getByRole("button", { name: /E2E/ }).first();
  await kbCard.waitFor({ timeout: 20_000 });
  await kbCard.click();
  await sleep(1200);
  return { app, page, rendererErrors };
}

let dataDir = "";
let libraryRoot = "";
let shotsDir = "";
let app = null;
let rendererErrors = [];
let shotIndex = 0;

async function shot(page, name) {
  shotIndex += 1;
  await page.screenshot({
    path: join(shotsDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`),
  });
}

function treeLocator(page) {
  return page.locator('[role="tree"][aria-label="资料库文件"]');
}

function rowLocator(page, name) {
  return treeLocator(page)
    .locator('[role="treeitem"]')
    .filter({ hasText: name })
    .first();
}

async function waitForFile(path, present, timeout = 8_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (existsSync(path) === present) return;
    await sleep(120);
  }
  throw new Error(`${present ? "missing" : "still present"}: ${path}`);
}

/** 原生笔记正文滚动容器的 scrollTop（编辑器自身不滚，滚动在父级） */
function editorScrollTop(page) {
  return page.evaluate(() => {
    const editor = document.querySelector(".kova-plate-editor");
    let el = editor?.parentElement ?? null;
    while (el) {
      const style = getComputedStyle(el);
      if (
        /(auto|scroll)/.test(style.overflowY) &&
        el.scrollHeight > el.clientHeight
      ) {
        return el.scrollTop;
      }
      el = el.parentElement;
    }
    return -1;
  });
}

/** 等平滑滚动结束：连续几次采样 scrollTop 不再变化 */
async function waitForScrollSettled(page, timeout = 8_000) {
  const started = Date.now();
  let last = -1;
  let stable = 0;
  while (Date.now() - started < timeout) {
    const current = await editorScrollTop(page);
    if (current > 0 && Math.abs(current - last) < 1) {
      stable += 1;
      if (stable >= 3) return current;
    } else {
      stable = 0;
    }
    last = current;
    await sleep(120);
  }
  throw new Error(`editor scroll did not settle (last scrollTop=${last})`);
}

/** 目标标题相对滚动容器顶部的偏移（锚点定位后应接近 16px） */
function headingOffset(page, text) {
  return page.evaluate((needle) => {
    const editor = document.querySelector(".kova-plate-editor");
    const heading = Array.from(
      editor?.querySelectorAll("h1,h2,h3,h4,h5,h6") ?? [],
    ).find((node) => (node.textContent ?? "").trim() === needle);
    let el = editor?.parentElement ?? null;
    while (el) {
      const style = getComputedStyle(el);
      if (
        /(auto|scroll)/.test(style.overflowY) &&
        el.scrollHeight > el.clientHeight
      ) {
        break;
      }
      el = el.parentElement;
    }
    if (!heading || !el) return null;
    return heading.getBoundingClientRect().top - el.getBoundingClientRect().top;
  }, text);
}

/** 编辑器工具栏相对滚动容器顶部的偏移：吸顶成功时应接近 0（而不是负值/滚走） */
function toolbarOffset(page) {
  return page.evaluate(() => {
    const editor = document.querySelector(".kova-plate-editor");
    const toolbar = editor?.querySelector(".kova-toolbar-scroll");
    let el = editor?.parentElement ?? null;
    while (el) {
      const style = getComputedStyle(el);
      if (
        /(auto|scroll)/.test(style.overflowY) &&
        el.scrollHeight > el.clientHeight
      ) {
        break;
      }
      el = el.parentElement;
    }
    if (!toolbar || !el) return null;
    return {
      offset:
        toolbar.getBoundingClientRect().top - el.getBoundingClientRect().top,
      scrollTop: el.scrollTop,
    };
  });
}

async function run() {
  checkPrereqs();
  await ensureDevServer();
  ensureElectronMain();

  dataDir = mkdtempSync(join(tmpdir(), "kova-library-notes-e2e-"));
  shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  libraryRoot = seedLibrary(dataDir);

  const launched = await launch(dataDir);
  app = launched.app;
  const page = launched.page;
  rendererErrors = launched.rendererErrors;

  // 1) .knote 编辑时右侧目录 + 锚点定位
  await rowLocator(page, "长笔记.knote").click();
  const editor = page.locator(".kova-plate-editor");
  await editor.waitFor({ timeout: 15_000 });
  const toc = page.getByRole("complementary", { name: "文档目录" });
  await toc.waitFor({ timeout: 15_000 });
  const tocText = await toc.innerText();
  assert(tocText.includes("第二节"), `TOC missing 第二节: ${tocText}`);
  assert(tocText.includes("第三节"), `TOC missing 第三节: ${tocText}`);
  await shot(page, "native-toc");

  const third = toc.getByRole("button", { name: /第三节/ }).first();
  await third.click();
  // 平滑滚动是异步的：等 scrollTop 稳定后再断言位置
  const scrollTop = await waitForScrollSettled(page);
  const offset = await headingOffset(page, "第三节");
  assert(scrollTop > 1_000, `editor should scroll deep, got ${scrollTop}`);
  assert(
    offset !== null && offset >= -8 && offset <= 40,
    `target heading should sit near the container top, got ${offset}`,
  );
  assert(
    (await third.getAttribute("aria-current")) === "page",
    "clicked heading should become the active TOC item",
  );
  const nativeToolbar = await toolbarOffset(page);
  assert(
    nativeToolbar &&
      nativeToolbar.scrollTop > 0 &&
      nativeToolbar.offset >= -2 &&
      nativeToolbar.offset <= 48,
    `.knote toolbar should stay sticky after scrolling, got ${JSON.stringify(nativeToolbar)}`,
  );
  await shot(page, "native-toc-scrolled");
  console.log("[e2e] .knote TOC & anchor scroll OK");

  // 1b) Markdown 文件复用同一 TocAside：目录点击同样能滚动定位
  await rowLocator(page, "Markdown 笔记.md").click();
  const mdEditor = page.locator(".kova-plate-editor");
  await mdEditor.waitFor({ timeout: 15_000 });
  const mdToc = page.getByRole("complementary", { name: "文档目录" });
  await mdToc.waitFor({ timeout: 15_000 });
  const mdTocText = await mdToc.innerText();
  assert(mdTocText.includes("第三节"), `Markdown TOC missing 第三节: ${mdTocText}`);
  const mdThird = mdToc.getByRole("button", { name: /第三节/ }).first();
  await mdThird.click();
  const mdScrollTop = await waitForScrollSettled(page);
  assert(
    mdScrollTop > 500,
    `Markdown editor should scroll deep, got ${mdScrollTop}`,
  );
  const mdToolbar = await toolbarOffset(page);
  assert(
    mdToolbar &&
      mdToolbar.scrollTop > 500 &&
      mdToolbar.offset >= -2 &&
      mdToolbar.offset <= 48,
    `Markdown toolbar should stay sticky after scrolling, got ${JSON.stringify(mdToolbar)}`,
  );
  await shot(page, "markdown-toc-scrolled");
  console.log("[e2e] Markdown TOC & anchor scroll OK");

  // 2) 右键 → 创建副本
  const sourcePath = join(libraryRoot, "长笔记.knote");
  const copyPath = join(libraryRoot, "长笔记 副本.knote");
  await rowLocator(page, "长笔记.knote").click({ button: "right" });
  const menu = page.getByRole("menu");
  await menu.waitFor({ timeout: 5_000 });
  assert(
    (await menu.innerText()).includes("创建副本"),
    "file context menu should offer 创建副本",
  );
  await page.getByRole("menuitem", { name: "创建副本", exact: true }).click();
  await waitForFile(copyPath, true);
  assert(
    readFileSync(copyPath, "utf8") === readFileSync(sourcePath, "utf8"),
    "duplicated note content should match the source",
  );
  await rowLocator(page, "长笔记 副本.knote").waitFor({ timeout: 10_000 });
  const selected = await treeLocator(page)
    .locator('[role="treeitem"][aria-selected="true"]')
    .allInnerTexts();
  assert(
    selected.some((text) => text.includes("长笔记 副本.knote")),
    `duplicated note should be selected, got [${selected.join(", ")}]`,
  );
  await shot(page, "duplicate");
  console.log("[e2e] context-menu duplicate OK");

  // 3) 聊天「+ → 引用资料库笔记…」只列笔记
  await page.getByText("新对话", { exact: true }).first().click();
  await sleep(1200);
  const plus = page.locator('button[aria-label="添加内容"]');
  await plus.waitFor({ timeout: 15_000 });
  await plus.click();
  await page.getByRole("menuitem", { name: "引用资料库笔记…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor({ timeout: 10_000 });
  const dialogText = await dialog.innerText();
  assert(dialogText.includes("长笔记.knote"), `picker missing note: ${dialogText}`);
  assert(
    dialogText.includes("Markdown 笔记.md"),
    `picker missing markdown note: ${dialogText}`,
  );
  assert(
    !dialogText.includes("图形.svg"),
    `picker should not list svg: ${dialogText}`,
  );
  assert(
    !dialogText.includes("样本.txt"),
    `picker should not list txt: ${dialogText}`,
  );
  await shot(page, "notes-only-picker");
  await page.keyboard.press("Escape");
  console.log("[e2e] notes-only picker OK");

  assert(
    rendererErrors.length === 0,
    `renderer errors during run: ${rendererErrors.join(" | ")}`,
  );

  const result = {
    tocEntries: tocText.split("\n").filter(Boolean).length,
    scrollTop,
    duplicated: existsSync(copyPath),
    pickerNotesOnly: true,
    rendererErrors: rendererErrors.length,
  };
  console.log(JSON.stringify(result, null, 2));
}

try {
  await run();
  console.log(`PASS: library notes e2e (shots: ${shotsDir})`);
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  if (app) {
    try {
      await shot(await app.firstWindow(), "failure");
    } catch {
      /* 已退出 */
    }
  }
  console.error(`[e2e] kept data: ${dataDir}`);
  console.error(`[e2e] shots: ${shotsDir}`);
  process.exitCode = 1;
} finally {
  if (app) {
    try {
      await app.close();
    } catch {
      /* 已退出 */
    }
  }
  stopDevServer();
  if (!keep && process.exitCode !== 1 && dataDir) {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

#!/usr/bin/env node
/**
 * 检查点会话隔离 E2E（mock OpenAI + 真实 Electron + 真实 sidecar + 真实 git）：
 *   node apps/electron/scripts/e2e-checkpoint-isolation.mjs
 *
 * 覆盖这次 v2 改造的核心行为：
 *  1. A 会话 write e2e-a.txt → checkpoint 条目 version=2、afterHash 存在、
 *     paths 包含 e2e-a.txt；
 *  2. A 结算后从外部修改 e2e-a.txt → 用 base→afterHash 再读 diff，行数不变；
 *  3. B 会话 bash touch e2e-b.txt（bash-only）→ paths=[]、unattributedPaths
 *     含 e2e-b.txt；e2e-b.txt 作为未归属的交付物进消息产物卡（c0b21ae4），
 *     检查点卡不出现（无本会话编辑证据）；
 *  4. A 的条目在 B 跑完后仍不含 e2e-b.txt；切回 A，检查点卡只显示自己的文件。
 *
 * 前置：playwright-core、electron、bun；渲染层复用已在跑的 next dev，
 * 没有则自动拉起（与 e2e-session-control 同款）。
 * 沙箱纪律：必须同时设 KOVA_DATA_DIR + KOVA_CREDENTIALS_FILE。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  appendFileSync,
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
import { startMockOpenAI } from "./mock-openai-server.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
const devPort = Number(process.env.KOVA_E2E_PORT ?? 3107);
const envDevUrl = process.env.KOVA_DEV_URL?.trim();
let devUrl = envDevUrl || `http://localhost:${devPort}`;
let keep = process.env.KEEP === "1";
let passed = false;
/** 失败时保留下来的 sandbox（含截图/会话数据），便于事后诊断 */
let artifactRoot = "";

const PROMPT_A = "E2E_CHECKPOINT_A 写一个交付文件";
const PROMPT_B = "E2E_CHECKPOINT_B 用 bash 建一个文件";
/** 新建会话快捷键：macOS 是 Cmd+N，其它平台 Ctrl+N（Playwright 键名） */
const NEW_SESSION_KEY = process.platform === "darwin" ? "Meta+n" : "Control+n";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function fail(message) {
  throw new Error(message);
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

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

/** 探测目标端口是不是本仓库的 Next dev（看启动占位标记，防误连别的服务）。 */
const reachableAt = async (url) => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return false;
    const html = await res.text();
    return html.includes("data-boot-splash");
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
  // `bun run dev` 通常占 3000；Next 不允许同目录再起第二个 dev server，
  // 强行 spawn 只会立刻退出。未显式指定 KOVA_DEV_URL 时顺手复用 3000，
  // 避免开发机上有 dev server 时 E2E 白等 150s。
  const commonUrl = "http://localhost:3000";
  if (!envDevUrl && devUrl !== commonUrl && (await reachableAt(commonUrl))) {
    devUrl = commonUrl;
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
    if (await reachableAt(devUrl)) {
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
  // 每次构建：本用例断言的就是主进程新 IPC（git_diff 的 toHash 静态读取），
  // 不能复用开发者机器上可能过期的 dist/main.cjs。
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
/** 与 waitFor 同，但返回第一个 truthy 值（检查点条目读取用） */
async function waitForValue(fn, label, timeoutMs = 60_000, intervalMs = 500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const bodyText = (page) => page.evaluate(() => document.body.innerText);
async function containsText(page, needle) {
  return (await bodyText(page)).includes(needle);
}
async function sendPrompt(page, text) {
  const composer = page.locator(".cm-content").last();
  await waitFor(async () => (await composer.count()) > 0, "composer", 20_000, 200);
  await composer.click();
  await sleep(150);
  await page.keyboard.type(text, { delay: 8 });
  await sleep(200);
  await page.keyboard.press("Enter");
}
/** 等最终文本；期间如有工具审批卡就点“批准/仅这一次”。 */
async function waitFinalText(page, needle, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await containsText(page, needle)) return;
    const approval = page.getByRole("button", { name: /批准|仅这一次/ }).first();
    if ((await approval.count()) > 0) {
      await approval.click().catch(() => {});
      await sleep(300);
      continue;
    }
    await sleep(400);
  }
  throw new Error(`timeout waiting for final text: ${needle}`);
}

const rowByTitle = (page, title) =>
  page.locator('[data-slot="aui_thread-list-item"]', { hasText: title }).first();

async function waitForTitle(page, title, label) {
  try {
    await waitFor(async () => (await rowByTitle(page, title).count()) > 0, label, 30_000);
  } catch (error) {
    const rows = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-slot="aui_thread-list-item"]')).map(
        (el) => el.innerText.replace(/\s+/g, " ").trim(),
      ),
    );
    console.error(`[e2e:diag] rows=${JSON.stringify(rows)}`);
    console.error(`[e2e:diag] body=${(await bodyText(page)).slice(0, 2500)}`);
    throw error;
  }
}

async function readCheckpoint(page, sessionId) {
  return page.evaluate((sid) => {
    const raw = localStorage.getItem(`pi-run-cp:${sid}`);
    if (!raw) return null;
    try {
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list.at(-1) ?? null : null;
    } catch {
      return null;
    }
  }, sessionId);
}

async function gitDiffBetween(page, { cwd, checkpoint, toHash, paths }) {
  const raw = await page.evaluate(
    async (args) => {
      const res = await window.kovaHost.invoke("git_diff", {
        cwd: args.cwd,
        checkpoint: args.checkpoint,
        ...(args.paths ? { paths: args.paths } : {}),
        toHash: args.toHash,
      });
      if (!res || res.ok !== true) {
        throw new Error(`git_diff failed: ${JSON.stringify(res)}`);
      }
      return res.value;
    },
    { cwd, checkpoint, toHash, paths },
  );
  return raw;
}

function git(cwd, ...args) {
  const r = execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return r;
}

function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "kova-e2e-checkpoint-ws-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# e2e checkpoint workspace\n");
  git(dir, "add", "-A");
  git(
    dir,
    "-c",
    "user.email=e2e@e2e",
    "-c",
    "user.name=e2e",
    "commit",
    "-q",
    "-m",
    "init",
  );
  return realpathSync(dir);
}

async function main() {
  checkPrereqs();
  ensureElectronMain();
  await ensureDevServer();

  const workspace = makeWorkspace();
  const mock = await startMockOpenAI({ log: (line) => console.log(line) });
  console.log(`[e2e] mock OpenAI: ${mock.baseUrl}`);
  console.log(`[e2e] workspace: ${workspace}`);

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-checkpoint-"));
  artifactRoot = dataDir;
  const shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  execFileSync(
    bunBin,
    [join(scriptDir, "e2e-session-control-seed.ts"), dataDir, mock.baseUrl, "auto", workspace],
    { stdio: "inherit" },
  );

  let app;
  let shotIndex = 0;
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
        // 桌面启动即整文件重建 ~/.kova/credentials.json：E2E 必须指到沙箱
        KOVA_CREDENTIALS_FILE: join(dataDir, "shared-credentials.json"),
        KOVA_RUN_LEASE_DIR: join(dataDir, "run-leases"),
        KOVA_WORKER_BIN: bunBin,
        KOVA_WORKER_ARGS: JSON.stringify(["src/index.ts"]),
        KOVA_WORKER_CWD: sidecarDir,
        // sidecar 的条目层 checkpoint 默认落 ~/.kova/checkpoints；E2E 必须隔离
        PI_CHECKPOINT_DIR: join(dataDir, "checkpoints"),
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
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`));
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
    await sleep(2500);
    await page.evaluate(() => {
      for (const el of Array.from(document.querySelectorAll("div.fixed.inset-0"))) {
        const z = getComputedStyle(el).zIndex;
        if (z && Number(z) >= 50) el.remove();
      }
    });
    await sleep(300);

    // ---- A：write 会话 ----
    await sendPrompt(page, PROMPT_A);
    await waitFinalText(page, "A done");
    // 项目组默认可能是折叠的：展开项目组，侧栏才会渲染会话行
    const projectHeader = page.locator("[data-project-drop]").first();
    if ((await projectHeader.count()) > 0) {
      await projectHeader.click().catch(() => {});
      await sleep(600);
    }
    await waitForTitle(page, "E2E A", "A title");
    const aSessionId = await page.evaluate(() => localStorage.getItem("pi-last-thread"));
    assert(aSessionId, "A session id not recorded");
    console.log(`[e2e] session A: ${aSessionId}`);

    const aEntry = await waitForValue(
      async () => {
        const entry = await readCheckpoint(page, aSessionId);
        // diffPaths 与 paths 是两步结算落上去的：只在 entry 首次出现就断言会
        // 撞上「paths 已有、diffPaths 还空」的窗口（实测间歇性复现）。
        return entry && entry.diffPaths?.includes("e2e-a.txt") ? entry : false;
      },
      "A checkpoint entry",
      25_000,
      500,
    );
    console.log(`[e2e] A entry: ${JSON.stringify({ version: aEntry.version, files: aEntry.files, paths: aEntry.paths, afterHash: !!aEntry.afterHash })}`);
    assert(aEntry.version === 2, "A checkpoint is not v2");
    assert(typeof aEntry.afterHash === "string" && aEntry.afterHash.length > 0, "A missing afterHash");
    assert(Array.isArray(aEntry.paths) && aEntry.paths.includes("e2e-a.txt"), "A paths missing e2e-a.txt");
    assert(Array.isArray(aEntry.diffPaths) && aEntry.diffPaths.includes("e2e-a.txt"), "A diffPaths missing e2e-a.txt");
    assert((aEntry.unattributedPaths ?? []).length === 0, "A should have no unattributed paths");
    assert(typeof aEntry.turnId === "string" && aEntry.turnId.length > 0, "A missing turnId");
    assert(aEntry.cwd === workspace, `A cwd mismatch: ${aEntry.cwd}`);

    // 这条链路在直播态只挂 checkpoint 卡：write 工具行/产物卡依赖历史投影的
    // assistant+toolResult 合并，运行态快照不保证合并完整（实测直播态
    // aui_tool-row / aui_message-artifacts 均缺席，刷新后历史重建才出现）。
    // 回看折叠正是「刷新/重进会话」之后的场景：重载让历史重建，产物卡与检查点
    // 卡一起就位，再验证开合；这也覆盖用户切回旧会话点卡片的真实路径。
    await page.reload({ waitUntil: "domcontentloaded" });
    await sleep(2200);
    const projectHeaderAfterReload = page.locator("[data-project-drop]").first();
    if ((await projectHeaderAfterReload.count()) > 0) {
      const expanded = await projectHeaderAfterReload.getAttribute("aria-expanded");
      if (expanded !== "true") {
        await projectHeaderAfterReload.click().catch(() => {});
        await sleep(500);
      }
    }
    const sessionEntry = page.locator("button").filter({ hasText: "E2E A" }).first();
    await sessionEntry.waitFor({ timeout: 15_000 });
    await sessionEntry.click();
    await sleep(1500);
    await waitFor(
      async () =>
        (
          await page.evaluate(() => {
            const el = document.querySelector('[data-slot="aui_message-artifacts"]');
            return el ? el.textContent ?? "" : "";
          })
        ).includes("e2e-a.txt"),
      "A artifact card after reload",
      15_000,
    );
    await shot(page, "A-artifact");

    // ---- 检查点卡折叠：开合不抖 + 连续点击只生效一次 ----
    // 采样窗口逐帧记录 scrollTop 与卡头视口位置；位移超过 2px 即判定抖动。
    const CARD_HEADER =
      '[data-slot="aui_message-checkpoint"] [role="button"][aria-expanded]';
    const sampleCard = async (durationMs = 800) =>
      page.evaluate(
        async ({ selector, durationMs }) => {
          const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
          const target = document.querySelector(selector);
          const card = document.querySelector('[data-slot="aui_message-checkpoint"]');
          const samples = [];
          const startedAt = performance.now();
          await new Promise((resolve) => {
            const tick = () => {
              const r = target?.getBoundingClientRect();
              const cr = card?.getBoundingClientRect();
              samples.push({
                t: Math.round(performance.now() - startedAt),
                top: Math.round(vp.scrollTop * 100) / 100,
                headerTop: r ? Math.round(r.top * 100) / 100 : null,
                cardTop: cr ? Math.round(cr.top * 100) / 100 : null,
                cardHeight: cr ? Math.round(cr.height) : null,
              });
              if (performance.now() - startedAt < durationMs) {
                requestAnimationFrame(tick);
              } else {
                resolve();
              }
            };
            requestAnimationFrame(tick);
          });
          return samples;
        },
        { selector: CARD_HEADER, durationMs },
      );
    const rangeOf = (values) =>
      values.length === 0 ? 0 : Math.max(...values) - Math.min(...values);
    await page.evaluate((selector) => {
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      const card = document.querySelector(selector);
      if (!card) return;
      const rect = vp.getBoundingClientRect();
      const docTop = card.getBoundingClientRect().top + vp.scrollTop - rect.top;
      vp.scrollTop = Math.max(0, docTop - 120);
    }, CARD_HEADER);
    // 屏外内容按 320px 占位，滚进来后才换成真实高度；等布局连续 300ms 稳定
    await sleep(150);
    await page.evaluate(async () => {
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      await new Promise((resolve) => {
        let last = vp.scrollTop;
        let stableSince = performance.now();
        const tick = () => {
          if (Math.abs(vp.scrollTop - last) > 0.5) {
            last = vp.scrollTop;
            stableSince = performance.now();
          }
          if (performance.now() - stableSince >= 300) {
            resolve();
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    });
    const cardHeader = page.locator(CARD_HEADER).first();
    assert((await cardHeader.count()) > 0, "checkpoint card header missing");
    const cardBefore = await cardHeader.getAttribute("aria-expanded");
    const expandPromise = sampleCard();
    await cardHeader.click();
    const expandSamples = await expandPromise;
    await sleep(300);
    const cardExpanded = await cardHeader.getAttribute("aria-expanded");
    assert(
      cardExpanded !== cardBefore,
      `checkpoint card expand state did not change: ${cardBefore} -> ${cardExpanded}`,
    );
    const expandScrollRange = rangeOf(expandSamples.map((s) => s.top));
    const expandHeaderRange = rangeOf(
      expandSamples.map((s) => s.headerTop).filter((v) => typeof v === "number"),
    );
    const expandDetail = JSON.stringify({
      scrollFirstLast: [expandSamples[0]?.top, expandSamples.at(-1)?.top],
      headerFirstLast: [expandSamples[0]?.headerTop, expandSamples.at(-1)?.headerTop],
      cardFirstLast: [expandSamples[0]?.cardTop, expandSamples.at(-1)?.cardTop],
      cardHeightFirstLast: [expandSamples[0]?.cardHeight, expandSamples.at(-1)?.cardHeight],
      worst: expandSamples.reduce((worst, sample, i) => {
        if (i === 0) return worst;
        const delta = Math.abs(sample.headerTop - expandSamples[i - 1].headerTop);
        return delta > (worst?.delta ?? 0) ? { delta, t: sample.t, ...sample } : worst;
      }, null),
    });
    assert(
      expandScrollRange <= 2 && expandHeaderRange <= 2,
      `checkpoint expand jitter: scroll=${expandScrollRange}px header=${expandHeaderRange}px ${expandDetail}`,
    );
    console.log(
      `[e2e] checkpoint expand stable ✓ (scroll ${expandScrollRange}px, header ${expandHeaderRange}px)`,
    );

    await sleep(320);
    const collapsePromise = sampleCard();
    await cardHeader.click();
    const collapseSamples = await collapsePromise;
    await sleep(300);
    const cardCollapsed = await cardHeader.getAttribute("aria-expanded");
    assert(
      cardCollapsed !== cardExpanded,
      `checkpoint card collapse state did not change: ${cardExpanded} -> ${cardCollapsed}`,
    );
    const collapseScrollRange = rangeOf(collapseSamples.map((s) => s.top));
    const collapseHeaderRange = rangeOf(
      collapseSamples
        .map((s) => s.headerTop)
        .filter((v) => typeof v === "number"),
    );
    assert(
      collapseScrollRange <= 2 && collapseHeaderRange <= 2,
      `checkpoint collapse jitter: scroll=${collapseScrollRange}px header=${collapseHeaderRange}px`,
    );
    console.log(
      `[e2e] checkpoint collapse stable ✓ (scroll ${collapseScrollRange}px, header ${collapseHeaderRange}px)`,
    );

    // 连点三次：只生效一次（收起 -> 展开后不再翻回）
    await sleep(320);
    const rapidBefore = await cardHeader.getAttribute("aria-expanded");
    const rapidPromise = sampleCard();
    for (let i = 0; i < 3; i += 1) {
      await cardHeader.click();
      await sleep(25);
    }
    const rapidSamples = await rapidPromise;
    await sleep(300);
    const rapidAfter = await cardHeader.getAttribute("aria-expanded");
    assert(
      rapidAfter !== rapidBefore,
      `checkpoint rapid-click should toggle once: ${rapidBefore} -> ${rapidAfter}`,
    );
    const rapidScrollRange = rangeOf(rapidSamples.map((s) => s.top));
    assert(
      rapidScrollRange <= 2,
      `checkpoint rapid-click jitter: scroll=${rapidScrollRange}px`,
    );
    console.log(
      `[e2e] checkpoint rapid-click throttled ✓ (${rapidBefore} -> ${rapidAfter}, scroll ${rapidScrollRange}px)`,
    );
    // 验完把卡片恢复成展开态，后续撤销用例按原剧本走
    if (rapidAfter === "false") {
      await cardHeader.click();
      await sleep(320);
    }
    await shot(page, "A-checkpoint-fold");

    // ---- 不可变 afterHash：外部改文件后再读 diff 应不变 ----
    // 先确认 ownership 层对 e2e-a.txt 的 undoable=true：证明 turnId 对齐，
    // 否则后面的“撤销预检拒绝”会变成无条件拒绝，测不到真实预检。
    const ownershipStatus = await page.evaluate(
      async (args) => {
        const raw = await window.kovaHost.invoke("pi_request", {
          payload: {
            type: "checkpoint_status",
            sessionId: args.sessionId,
            cwd: args.cwd,
            turnId: args.turnId,
          },
          timeoutMs: 15_000,
        });
        const value = raw?.ok === true ? raw.value : raw;
        return typeof value === "string" ? JSON.parse(value) : value;
      },
      { sessionId: aSessionId, cwd: workspace, turnId: aEntry.turnId },
    );
    const aOwned = ownershipStatus?.files?.find(
      (file) => file.rel === "e2e-a.txt",
    );
    assert(
      aOwned?.undoable === true,
      "A ownership row should be undoable before external edit",
    );
    console.log("[e2e] A ownership undoable before external edit ✓");

    const diffBefore = await gitDiffBetween(page, {
      cwd: workspace,
      checkpoint: aEntry.hash,
      toHash: aEntry.afterHash,
      paths: aEntry.diffPaths,
    });
    const aBefore = diffBefore?.files?.find((f) => f.path === "e2e-a.txt");
    assert(aBefore, "A base→after diff missing e2e-a.txt");
    appendFileSync(join(workspace, "e2e-a.txt"), "external edit after settle\n");
    const diffAfter = await gitDiffBetween(page, {
      cwd: workspace,
      checkpoint: aEntry.hash,
      toHash: aEntry.afterHash,
      paths: aEntry.diffPaths,
    });
    const aAfter = diffAfter?.files?.find((f) => f.path === "e2e-a.txt");
    assert(aAfter, "A base→after diff missing e2e-a.txt after external edit");
    assert(
      aBefore.added === aAfter.added && aBefore.removed === aAfter.removed,
      `afterHash diff drifted: before +${aBefore.added}-${aBefore.removed}, after +${aAfter.added}-${aAfter.removed}`,
    );
    console.log("[e2e] afterHash immutable ✓");

    // 整轮撤销预检：A 的文件已被外部追加，ownership 的 undoable 应为 false，
    // 点“确认撤销”必须被拒绝，而不是把外部改动一起回退。
    const aCardNow = page.locator('[data-slot="aui_message-checkpoint"]').first();
    await waitFor(async () => (await aCardNow.count()) > 0, "A checkpoint card before undo", 20_000);
    // 注意：卡片头部本身是 role=button（含“撤销”文本），必须只点真正的
    // <button>；用精确 accessible name，避免命中“确认撤销”。
    await aCardNow.getByRole("button", { name: "撤销", exact: true }).click();
    await aCardNow
      .getByRole("button", { name: "确认撤销", exact: true })
      .click();
    await waitFor(
      async () => (await containsText(page, "已拒绝整轮撤销")) === true,
      "whole-turn undo rejection after external edit",
      15_000,
    );
    assert(
      !(await containsText(page, "撤销失败")),
      "undo should be rejected by preflight, not fail later in git apply",
    );
    console.log("[e2e] undo preflight rejected external-edited file ✓");

    // ---- B：bash-only 会话 ----
    await page.keyboard.press(NEW_SESSION_KEY);
    await sleep(1000);
    await sendPrompt(page, PROMPT_B);
    await waitFinalText(page, "B done");
    await waitForTitle(page, "E2E B", "B title");
    const bSessionId = await page.evaluate(() => localStorage.getItem("pi-last-thread"));
    assert(bSessionId && bSessionId !== aSessionId, "B session id missing");
    console.log(`[e2e] session B: ${bSessionId}`);

    const bEntry = await waitForValue(
      async () => {
        const entry = await readCheckpoint(page, bSessionId);
        return entry ?? false;
      },
      "B checkpoint entry",
      20_000,
      500,
    );
    console.log(`[e2e] B entry: ${JSON.stringify({ version: bEntry.version, files: bEntry.files, paths: bEntry.paths, unattributed: bEntry.unattributedPaths })}`);
    assert(bEntry.version === 2, "B checkpoint is not v2");
    assert(Array.isArray(bEntry.paths) && bEntry.paths.length === 0, "B paths should be empty (bash-only)");
    assert(bEntry.files === 0, "B files should be 0");
    assert(
      Array.isArray(bEntry.diffPaths) && bEntry.diffPaths.includes("e2e-b.txt"),
      "B diffPaths missing e2e-b.txt",
    );
    assert(
      Array.isArray(bEntry.unattributedPaths) &&
        bEntry.unattributedPaths.includes("e2e-b.txt"),
      "B unattributedPaths missing e2e-b.txt",
    );

    // c0b21ae4 起：检查点条目里未归属的交付物（git 仓库内 bash/脚本直接写盘、不经
    // write/edit）并入产物卡。B 用 bash touch 产出 e2e-b.txt，.txt 属于交付物 →
    // 产物卡出现并列出 e2e-b.txt。候选来自检查点条目而非历史投影，直播态就该在
    const bArtifactsText = async () =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-slot="aui_message-artifacts"]'))
          .map((el) => el.textContent ?? "")
          .join("\n"),
      );
    await waitFor(
      async () => (await bArtifactsText()).includes("e2e-b.txt"),
      "B artifact card lists e2e-b.txt",
      20_000,
    );
    assert(!(await bArtifactsText()).includes("e2e-a.txt"), "B artifact card leaked e2e-a.txt (A's file)");

    // A 的条目不受 B 影响
    const aAfterB = await readCheckpoint(page, aSessionId);
    assert(
      Array.isArray(aAfterB?.paths) && !aAfterB.paths.includes("e2e-b.txt"),
      "A checkpoint paths leaked e2e-b.txt",
    );

    // ---- B 的检查点卡：无会话编辑的条目不再占消息流 ----
    // 8a5fc6ec 起渲染层过滤 files=0 且 paths 为空的条目（未归属改动归 Git 面板），
    // B 是 bash-only、没有本会话编辑证据，因此不应出现检查点卡；条目本身
    // （unattributedPaths 含 e2e-b.txt）已在上面的 host 断言里校验过。
    await shot(page, "B-after");
    const bCard = page.locator('[data-slot="aui_message-checkpoint"]');
    assert(
      (await bCard.count()) === 0,
      "bash-only B should not render a checkpoint card (no session edits)",
    );
    assert(
      !(await containsText(page, "另有 1 个工作区改动未归属")),
      "B header badge should be gone with the suppressed card",
    );
    await shot(page, "B-checkpoint");

    // ---- 切回 A：检查点卡只显示自己的文件 ----
    await rowByTitle(page, "E2E A")
      .locator('[data-slot="aui_thread-list-item-trigger"]')
      .click();
    await sleep(800);
    const aCard = page.locator('[data-slot="aui_message-checkpoint"]').first();
    await waitFor(async () => (await aCard.count()) > 0, "A checkpoint card", 20_000);
    const aHeader = aCard.locator('[role="button"]').first();
    await aHeader.click();
    await waitFor(
      async () => (await aCard.innerText()).includes("e2e-a.txt"),
      "A card file list",
      10_000,
    );
    const aCardText = await aCard.innerText();
    assert(!aCardText.includes("e2e-b.txt"), "A card leaked e2e-b.txt");
    await shot(page, "A-checkpoint");

    assert(consoleErrors.length === 0, `renderer errors: ${JSON.stringify(consoleErrors)}`);
    passed = true;
    console.log("\nALL PASS");
  } finally {
    await app?.close().catch(() => {});
    mock.server.close();
    stopDevServer();
    if (!keep && passed) {
      rmSync(dataDir, { force: true, recursive: true });
      rmSync(workspace, { force: true, recursive: true });
    } else {
      console.log(`[e2e] artifacts kept at ${dataDir}`);
      console.log(`[e2e] workspace kept at ${workspace}`);
    }
  }
}

main().catch((error) => {
  console.error(`\nE2E FAIL: ${error instanceof Error ? error.stack : String(error)}`);
  if (artifactRoot) console.error(`[e2e] failure artifacts: ${artifactRoot}/shots`);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * 发送钉顶端到端测试（隔离数据目录 + 本地 mock 模型 + 真实渲染层）：
 *   node apps/electron/scripts/e2e-send-pin-top.mjs
 *   或 bun run --filter kova-electron-main e2e:send-pin-top
 *
 * 回归目标（2026-12-14）：发送后，用户气泡应**直接**钉在视口顶部
 * （ThreadController 发送时登记接管意图 → PromoteTopAnchor 建临时 target +
 * instant 钉顶），而不是「先落在列表末尾、等首个 token 再被框架的 smooth
 * 滚动拉上去」。两条消息都测：首条（空会话）与第二条（已有上一轮 assistant，
 * 用户气泡 id 的激活口径必须覆盖 assistant 占位同帧出现的情况）。
 *
 * 断言：
 *  1. 气泡上屏后 ≤2s 内贴顶（顶边相对视口 ≤4px）；
 *  2. 到位过程不是 smooth 拉升——首次出现到贴顶 ≤250ms（instant 钉顶的特征；
 *     smooth 通常 >300ms 且中间有连续中间值）；
 *  3. 第二条消息同样满足 1/2。
 *
 * mock 首 token 延迟 REPLY_DELAY_MS：钉顶窗口是「气泡已上屏、assistant 消息
 * 还没建」；立即回包会让两者同帧出现，测试会误判成 smooth。
 *
 * 截图目录打印在结尾；成功清理数据目录（KEEP=1 保留）。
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
const devUrl = process.env.KOVA_DEV_URL ?? "http://localhost:3000";
const keep = process.env.KEEP === "1";
const PROMPT = `钉顶回归测试 ${Date.now()}`;
const TOL_PX = 4;
const PIN_SETTLE_MS = 2500;
/** 首 token 延迟：给「用户气泡已上屏、assistant 未建」的锚点窗口留出时间 */
const REPLY_DELAY_MS = 800;
/** instant 钉顶 vs smooth 拉升的分界：超过视为平滑滚动 */
const SMOOTH_THRESHOLD_MS = 250;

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(message) {
  throw new Error(message);
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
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
  fail(`next dev did not become reachable at ${devUrl} within 120s`);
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

// 流式返回两句话：保证首个 token 之后还有内容在流——钉顶必须发生在
// 首个 token 之前（接管抢在框架 smooth 之前），而不是靠回复出现后的校准。
const REPLY_LINES = ["第一句：气泡应当直接钉在视口顶部。", "第二句：没有平滑拉升。"];
/** 先发一段思考再发正文：验证主聊天结束后的「思考 · 持续 N 秒」 */
const REASONING_TEXT = "先想一下钉顶窗口。";

function startMockProvider() {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      const model = "mock-model";
      const id = `chatcmpl-${Date.now()}`;
      const chunkOf = (delta, finish) => ({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      // 首 token 延迟：钉顶发生在「用户气泡已上屏、assistant 消息还没建」的
      // 窗口。立即回包会让 assistant 消息和气泡同帧出现，lastRole 直接变成
      // assistant，锚点窗口被跳过（测试会误判成 smooth 滚动）。
      setTimeout(() => {
        if (res.writableEnded) return;
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        // 先单独发 reasoning 帧并留出间隔：让 reasoning 组在流式期间真的成为
        // 「最后一个 part」，计时才会 start→end 结算（同帧到达会被当成一帧）。
        res.write(
          `data: ${JSON.stringify(
            chunkOf(
              { role: "assistant", reasoning_content: REASONING_TEXT },
              null,
            ),
          )}\n\n`,
        );
        setTimeout(() => {
          if (res.writableEnded) return;
          // 一次性写完两句话 + stop：钉顶发生在首个 token 之前（我们关心的
          // 窗口），流式节奏不是本测试的目标；分段 setInterval 反而会被缓冲
          // 吃掉、拖垮「第二句可见」的等待。
          for (const lineText of REPLY_LINES) {
            res.write(
              `data: ${JSON.stringify(
                chunkOf({ role: "assistant", content: lineText }, null),
              )}\n\n`,
            );
          }
          res.write(
            `data: ${JSON.stringify(
              chunkOf({}, "stop", {
                prompt_tokens: 10,
                completion_tokens: 20,
                total_tokens: 30,
              }),
            )}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }, 350);
      }, REPLY_DELAY_MS);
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
  return injected;
}

function checkPrereqs() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) {
    fail("bun not found as an absolute path (set BUN_BIN); sidecar runs from source");
  }
}

/** 采样气泡贴顶过程：返回 { samples, pinned, firstSeenAtMs, pinnedAtMs, reachedAtMs } */
async function samplePin(page, prompt) {
  return page.evaluate(
    ({ prompt, settleMs, tol }) => {
      const viewport = Array.from(document.querySelectorAll("*")).find((d) => {
        const s = getComputedStyle(d);
        return (
          (s.overflowY === "auto" || s.overflowY === "scroll") &&
          d.dataset.slot === "aui_thread-viewport"
        );
      });
      if (!viewport) return { error: "NO_VIEWPORT" };

      const findBubble = () => {
        const roots = document.querySelectorAll(
          '[data-slot="aui_user-message-root"]',
        );
        const last = roots[roots.length - 1];
        if (!last || !last.textContent?.includes(prompt)) return null;
        return last;
      };

      const samples = [];
      let firstSeenAtMs = null;
      let pinnedAtMs = null;
      const startedAt = performance.now();
      // 贴顶目标（钉顶写入口径）：气泡的 layoutOffsetTop - scrollTop。
      // 视口自带 pt-4（16px）设计留白：offsetTop 链把它算进去，钉顶后的
      // 稳态值就是 16px 附近——容差按「视口 padding-top + tol」计。
      const padTop = parseFloat(getComputedStyle(viewport).paddingTop) || 0;
      const settleTol = tol + padTop;
      const layoutOffsetTop = (element, ancestor) => {
        let top = 0;
        let current = element;
        while (current && current !== ancestor) {
          top += current.offsetTop;
          current = current.offsetParent;
        }
        return current === ancestor ? top : null;
      };
      return new Promise((resolve) => {
        const tick = () => {
          const bubble = findBubble();
          const now = performance.now() - startedAt;
          if (bubble) {
            const offsetTop = layoutOffsetTop(bubble, viewport);
            const offset =
              offsetTop === null
                ? null
                : Math.round(offsetTop - viewport.scrollTop);
            const prev = samples[samples.length - 1];
            if (offset !== null && (!prev || prev.offset !== offset)) {
              samples.push({
                t: Math.round(now),
                offset,
                top: Math.round(viewport.scrollTop),
              });
            }
            if (offset !== null && firstSeenAtMs === null) {
              firstSeenAtMs = Math.round(now);
            }
            if (offset !== null && offset <= settleTol && pinnedAtMs === null) {
              pinnedAtMs = Math.round(now);
            }
            if (offset !== null && offset <= settleTol && now >= 300) {
              resolve({
                samples,
                pinned: true,
                firstSeenAtMs,
                pinnedAtMs,
                reachedAtMs: Math.round(now),
              });
              return;
            }
          }
          if (now >= settleMs) {
            resolve({
              samples,
              pinned: false,
              firstSeenAtMs,
              pinnedAtMs,
              reachedAtMs: null,
            });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    },
    { prompt, settleMs: PIN_SETTLE_MS, tol: TOL_PX },
  );
}

async function run() {
  checkPrereqs();
  await ensureDevServer();
  ensureElectronMain();

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-pin-data-"));
  const shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-pin-shots-"));

  const mock = await startMockProvider();
  console.log(`[e2e] data: ${dataDir}`);
  console.log(`[e2e] shots: ${shotsDir}`);
  console.log(`[e2e] mock: ${mock.baseUrl}`);

  let app = null;
  let ok = false;
  let result = {};
  let result2 = {};
  try {
    ({ app } = await launch(dataDir));
    const page = await app.firstWindow();
    await injectMockModel(page, mock.baseUrl);
    await sleep(600);

    // 选模型（首启引导的「请选择模型」入口）。可能出现引导/更新弹层挡住
    // 点击：先按 Escape 收掉当前弹层再点。
    try {
      await page.keyboard.press("Escape");
      await sleep(400);
    } catch {
      /* 无弹层 */
    }
    await page.getByText("请选择模型", { exact: true }).first().click();
    await sleep(600);
    await page.getByText("Mock Model", { exact: true }).last().click();
    await sleep(700);

    // 发送：立即开始采样（键盘 Enter 落下即计时，钉顶判定与上屏同帧开始）
    const editor = page.locator('[contenteditable="true"]').first();
    await editor.click();
    await editor.fill(PROMPT);
    const samplePromise = samplePin(page, PROMPT);
    await page.keyboard.press("Enter");
    result = await samplePromise;
    await page.screenshot({ path: join(shotsDir, "after-send.png") });

    if (result.error) fail(`sampling failed: ${result.error}`);
    assert(result.pinned === true, `bubble never reached top: ${JSON.stringify(result.samples)}`);
    // smooth 拉升检测：从气泡首次出现到贴顶的耗时超过阈值即为平滑滚动。
    // pinnedWithinMs = pinnedAtMs - firstSeenAtMs：pinnedAtMs 是首次越过
    // 贴顶容差的时刻（采样至少跑到 300ms 才 resolve，直接用 reachedAtMs 会把
    // 等待结算的时间也算进去，248ms/250ms 的假边界即为此）。
    const pinDurationMs =
      result.firstSeenAtMs !== null && result.pinnedAtMs !== null
        ? result.pinnedAtMs - result.firstSeenAtMs
        : null;
    assert(
      pinDurationMs !== null && pinDurationMs <= SMOOTH_THRESHOLD_MS,
      `pin took ${pinDurationMs}ms (> ${SMOOTH_THRESHOLD_MS}ms, looks like smooth scroll): ${JSON.stringify(result.samples)}`,
    );
    // 回复仍在流式（mock 分 900ms/句）：钉顶后内容照常追加，锚点没把流挡死
    await page
      .getByText(REPLY_LINES[1], { exact: false })
      .first()
      .waitFor({ timeout: 20_000 });
    await page.screenshot({ path: join(shotsDir, "streamed.png") });

    // 第二条消息（上一条 assistant 还在消息流里）：发送意图不能在「最后一条
    // 是 assistant」的渲染里被提前清掉，否则只有首条消息能瞬时钉顶。
    await sleep(1200);
    const prompt2 = `${PROMPT} 二`;
    const editor2 = page.locator('[contenteditable="true"]').first();
    await editor2.click();
    await editor2.fill(prompt2);
    const samplePromise2 = samplePin(page, prompt2);
    await page.keyboard.press("Enter");
    result2 = await samplePromise2;
    await page.screenshot({ path: join(shotsDir, "after-send-2.png") });
    if (result2.error) fail(`second sampling failed: ${result2.error}`);
    assert(
      result2.pinned === true,
      `second bubble never reached top: ${JSON.stringify(result2.samples)}`,
    );
    const pinDuration2 =
      result2.firstSeenAtMs !== null && result2.pinnedAtMs !== null
        ? result2.pinnedAtMs - result2.firstSeenAtMs
        : null;
    assert(
      pinDuration2 !== null && pinDuration2 <= SMOOTH_THRESHOLD_MS,
      `second pin took ${pinDuration2}ms (> ${SMOOTH_THRESHOLD_MS}ms, looks like smooth scroll): ${JSON.stringify(result2.samples)}`,
    );

    // 回复落地、临时锚点撤掉后（IDLE_CLEAR_MS=2s）的位置只记录不判定：
    // 短会话内容放得下时视口自然回到 scrollTop=0，用户气泡回到文档流位置；
    // 本测试只关心「发送后到回复前」是否瞬时钉顶。
    await page
      .getByText(REPLY_LINES[1], { exact: false })
      .last()
      .waitFor({ timeout: 20_000 });
    await sleep(2500);
    const settled = await page.evaluate(() => {
      const viewport = document.querySelector('[data-slot="aui_thread-viewport"]');
      const roots = document.querySelectorAll('[data-slot="aui_user-message-root"]');
      const last = roots[roots.length - 1];
      if (!viewport || !last) return null;
      let top = 0;
      let current = last;
      while (current && current !== viewport) {
        top += current.offsetTop;
        current = current.offsetParent;
      }
      return {
        offset: Math.round(top - viewport.scrollTop),
        top: Math.round(viewport.scrollTop),
      };
    });
    console.log(`[e2e] settled after turn: ${JSON.stringify(settled)}`);

    // 主聊天的思考块虽然保持收起（没传 streaming），但 timingActive 要能
    // 结算出「思考 · 持续 N 秒」；此前只有子智能体面板能显示。
    const reasoningLabel = await page
      .locator('[data-slot="reasoning-trigger-label"]')
      .last()
      .textContent();
    console.log(`[e2e] reasoning label: ${reasoningLabel}`);
    assert(
      reasoningLabel?.includes("持续") || reasoningLabel?.includes("Thought"),
      `reasoning duration label missing: ${JSON.stringify(reasoningLabel)}`,
    );

    console.log(
      `[e2e] pinned within ${pinDurationMs}ms (≤ ${SMOOTH_THRESHOLD_MS}ms, instant)`,
    );
    console.log(
      `[e2e] second send pinned within ${pinDuration2}ms (≤ ${SMOOTH_THRESHOLD_MS}ms, instant)`,
    );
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
      "/tmp/kova-send-pin-top-e2e.json",
      JSON.stringify({ ...result, second: result2, ok }, null, 2),
    );
    if (ok && !keep) {
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* 清扫失败非致命 */
      }
      console.log(`[e2e] PASS — screenshots: ${shotsDir}`);
    } else {
      console.log(`[e2e] FAIL — kept data: ${dataDir}; screenshots: ${shotsDir}`);
    }
  }
}

run().catch((error) => {
  console.error("[e2e] failed:", error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});

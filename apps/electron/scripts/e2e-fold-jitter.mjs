#!/usr/bin/env node
/**
 * 折叠抖动 / 连续点击节流 E2E（沙箱数据 + 真实 Electron 渲染层，不依赖模型）：
 *   node apps/electron/scripts/e2e-fold-jitter.mjs
 *   或 bun run --filter kova-electron-main e2e:fold-jitter
 *
 * 覆盖：
 *  1. 轮次摘要单次展开 / 收起：动画期间 scrollTop 与点击目标视口位置不抖；
 *  2. 同一摘要三连击：只生效一次（动画窗口内后续点击被节流）；
 *  3. 两个不同摘要 25ms 内连续点击：第二个被全局节流吞掉；
 *  4. 长用户消息展开按钮连点：只生效一次，滚动位置不变；
 *  5. 过程区「思考」触发器连点：只生效一次，滚动位置不抖。
 *
 * 抖动判定不是只看最终状态：页面内用 requestAnimationFrame 逐帧采样
 * scrollTop 与目标元素 top，任何一帧位移超过 2px 都算失败。
 *
 * 隔离：mkdtemp 的 KOVA_DATA_DIR；同时设 KOVA_CREDENTIALS_FILE，
 * 避免桌面启动重建用户级共享凭据镜像。数据由 seed 脚本生成。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
const devUrl = process.env.KOVA_DEV_URL ?? "http://localhost:3000";
const keep = process.env.KEEP === "1";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function ensureElectronMain() {
  const out = join(electronDir, "dist", "main.cjs");
  if (existsSync(out)) return;
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

function checkPrereqs() {
  if (!existsSync(electronPath)) {
    throw new Error(`electron binary not found: ${electronPath}`);
  }
  if (!bunBin || !existsSync(bunBin)) {
    throw new Error("bun not found as an absolute path (set BUN_BIN)");
  }
}

/** 侧栏会话可能在项目组里（项目组默认折叠）：先展开再点标题 */
async function openSessionByTitle(page, title) {
  const projectHeader = page.locator("[data-project-drop]").first();
  if ((await projectHeader.count()) > 0) {
    const expanded = await projectHeader.getAttribute("aria-expanded");
    if (expanded !== "true") {
      await projectHeader.click().catch(() => {});
      await sleep(400);
    }
  }
  const button = page.locator("button").filter({ hasText: title }).first();
  await button.waitFor({ timeout: 15_000 });
  await button.click();
}

const results = [];
const failures = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  if (ok) {
    console.log(`[pass] ${name}${detail ? ` · ${detail}` : ""}`);
  } else {
    failures.push({ name, detail });
    console.error(`[fail] ${name}${detail ? ` · ${detail}` : ""}`);
  }
}

const SUMMARY_BUTTON = '[data-slot="aui_turn-summary"] button';
const REASONING_TRIGGER = '[data-slot="reasoning-trigger"]';

const readState = (page) =>
  page.evaluate(() => {
    const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
    const rect = vp.getBoundingClientRect();
    return {
      scrollTop: vp.scrollTop,
      scrollHeight: vp.scrollHeight,
      clientHeight: vp.clientHeight,
      summaries: [...vp.querySelectorAll('[data-slot="aui_turn-summary"]')].map(
        (el, i) => {
          const button = el.querySelector("button");
          const r = el.getBoundingClientRect();
          return {
            i,
            top: r.top,
            height: r.height,
            expanded: button?.getAttribute("aria-expanded"),
            visible: r.top >= rect.top && r.bottom <= rect.bottom,
            docTop: r.top + vp.scrollTop - rect.top,
          };
        },
      ),
    };
  });

const readTriggers = (page) =>
  page.evaluate(() => {
    const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
    const rect = vp.getBoundingClientRect();
    return [...vp.querySelectorAll('[data-slot="reasoning-trigger"]')].map(
      (el, i) => {
        const r = el.getBoundingClientRect();
        return {
          i,
          top: r.top,
          expanded: el.getAttribute("aria-expanded"),
          visible: r.top >= rect.top && r.bottom <= rect.bottom,
        };
      },
    );
  });


/** 等视口滚动位置连续 quietMs 不变：大段跳转后 content-visibility 的占位
 *  还会继续收敛一两拍，必须等它落定再采样，否则会把布局收敛误判成抖动。 */
async function settleViewport(page, quietMs = 300, timeoutMs = 4000) {
  const startedAt = Date.now();
  let last = null;
  let stableSince = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const top = await page.evaluate(() => {
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      return vp ? vp.scrollTop : null;
    });
    if (top === null) return null;
    if (last === null || Math.abs(top - last) > 0.5) {
      last = top;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= quietMs) {
      return top;
    }
    await sleep(50);
  }
  return last;
}

async function scrollToSummary(page, index, offset = 120) {
  await page.evaluate(
    ({ index, offset }) => {
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      const el = [...vp.querySelectorAll('[data-slot="aui_turn-summary"]')][index];
      if (!el) return;
      const rect = vp.getBoundingClientRect();
      const docTop = el.getBoundingClientRect().top + vp.scrollTop - rect.top;
      vp.scrollTop = Math.max(0, docTop - offset);
    },
    { index, offset },
  );
  await sleep(200);
  await settleViewport(page);
}

async function startSampler(
  page,
  selector,
  index,
  durationMs = 900,
  last = false,
  marker = "",
) {
  await page.evaluate(
    ({ selector, index, durationMs, last, marker }) => {
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      const pick = () => {
        if (marker) {
          const all = [...document.querySelectorAll("p, span, div, li")].filter(
            (el) => el.textContent?.includes(marker),
          );
          return all.at(-1) ?? null;
        }
        if (!last) return document.querySelectorAll(selector)[index] ?? null;
        const all = [...document.querySelectorAll(selector)];
        const vr = vp.getBoundingClientRect();
        const visible = all.filter((el) => {
          const r = el.getBoundingClientRect();
          return r.bottom > vr.top && r.top < vr.bottom;
        });
        return visible.at(-1) ?? all.at(-1) ?? null;
      };
      const startedAt = performance.now();
      const samples = [];
      let prevTop = vp.scrollTop;
      window.__foldJitter = { samples, done: false, jump: null };
      const tick = () => {
        const target = pick();
        const r = target?.getBoundingClientRect();
        const top = vp.scrollTop;
        samples.push({
          t: performance.now() - startedAt,
          scrollTop: top,
          targetTop: r ? r.top : null,
          targetBottom: r ? r.bottom : null,
          running: !!document.querySelector(
            'button[aria-label^="停止当前回复"]',
          ),
        });
        if (Math.abs(top - prevTop) > 40) {
          const delta = Math.abs(top - prevTop);
          if (!window.__foldJitter.jump || delta > window.__foldJitter.jump.delta) {
            window.__foldJitter.jump = {
              delta,
              t: performance.now() - startedAt,
              before: prevTop,
              after: top,
              scrollHeight: vp.scrollHeight,
              targetRect: r
                ? { top: r.top, bottom: r.bottom, height: r.height }
                : null,
              contents: [
                ...document.querySelectorAll(
                  '[data-slot="aui_assistant-message-content"]',
                ),
              ]
                .slice(-3)
                .map((el) => {
                  const cr = el.getBoundingClientRect();
                  return {
                    top: cr.top,
                    bottom: cr.bottom,
                    height: cr.height,
                    text: (el.innerText || "").slice(0, 30),
                  };
                }),
              processes: [
                ...document.querySelectorAll('[data-slot="aui_turn-process"]'),
              ]
                .slice(-3)
                .map((el) => {
                  const pr = el.getBoundingClientRect();
                  return {
                    top: pr.top,
                    bottom: pr.bottom,
                    height: pr.height,
                  };
                }),
              summaries: [
                ...document.querySelectorAll('[data-slot="aui_turn-summary"]'),
              ]
                .slice(-3)
                .map((el) => ({
                  text: (el.innerText || "").slice(0, 30),
                  hasButton: !!el.querySelector("button"),
                })),
            };
          }
        }
        prevTop = top;
        if (performance.now() - startedAt < durationMs) {
          requestAnimationFrame(tick);
        } else {
          window.__foldJitter.done = true;
        }
      };
      requestAnimationFrame(tick);
    },
    { selector, index, durationMs, last, marker },
  );
}

async function readSampler(page) {
  await page.waitForFunction(() => window.__foldJitter?.done === true, {
    timeout: 3000,
  });
  return page.evaluate(() => {
    const data = window.__foldJitter;
    window.__foldJitter = null;
    window.__foldJitterLastJump = data?.jump ?? null;
    return data?.samples ?? [];
  });
}

const range = (values) => {
  if (values.length === 0) return 0;
  return Math.max(...values) - Math.min(...values);
};

const click = (page, selector, index) =>
  page.evaluate(
    ({ selector, index }) => {
      document.querySelectorAll(selector)[index]?.click();
    },
    { selector, index },
  );

async function main() {
  checkPrereqs();
  ensureElectronMain();
  await ensureDevServer();

  const dataDir = mkdtempSync(join(tmpdir(), "kova-fold-jitter-"));
  const shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  const mock = await startMockOpenAI({ log: (line) => console.log(line) });
  console.log(`[e2e] mock OpenAI: ${mock.baseUrl}`);
  execFileSync(
    bunBin,
    [join(scriptDir, "e2e-fold-jitter-seed.ts"), dataDir, mock.baseUrl],
    { stdio: "inherit" },
  );

  const app = await _electron.launch({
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
    timeout: 120_000,
  });

  const errors = [];
  let page = null;
  try {
    await sleep(2500);
    page = app.windows().find((p) => p.url().startsWith(devUrl)) ?? null;
    if (!page) page = await app.firstWindow({ timeout: 60_000 });
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text().slice(0, 300));
    });
    page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));

    // 跳过引导：localStorage 标记 + 兜底点「稍后再说」
    await page.evaluate(() => {
      localStorage.setItem("onboarding.completed.v1", "1");
      const raw = localStorage.getItem("ui.prefs");
      const prefs = raw ? JSON.parse(raw) : {};
      localStorage.setItem("ui.prefs", JSON.stringify({ ...prefs, locale: "zh" }));
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await sleep(1800);
    const skip = page.getByText("稍后再说", { exact: false }).first();
    if (await skip.count()) {
      await skip.click().catch(() => {});
      await sleep(400);
    }
    const whatsNew = page.getByRole("button", { name: "知道了", exact: true });
    await whatsNew.waitFor({ timeout: 3000 }).catch(() => {});
    if (await whatsNew.isVisible().catch(() => false)) {
      await whatsNew.click();
      await sleep(300);
    }

    await openSessionByTitle(page, "折叠抖动 E2E");
    // 等分帧补挂把 16 轮全部挂上：补挂会在顶部插入历史并补偿 scrollTop，
    // 没等它结束就采样会把补挂位移误判成折叠抖动。
    await page.waitForFunction(
      () =>
        document.querySelectorAll('[data-slot="aui_turn-summary"]').length >= 16,
      { timeout: 20_000 },
    );
    await sleep(1000);

    // ── 1. 单次展开/收起：滚动位置与目标位置都不抖 ──────────────────────
    await scrollToSummary(page, 12, 120);
    let state = await readState(page);
    let visible = state.summaries.filter((s) => s.visible);
    check(
      "轮次摘要可见（可执行后续采样）",
      visible.length >= 1,
      `visible=${visible.length}`,
    );
    const target = visible[0];
    const initialScroll = state.scrollTop;
    await startSampler(page, SUMMARY_BUTTON, target.i);
    await click(page, SUMMARY_BUTTON, target.i);
    let samples = await readSampler(page);
    await sleep(250);
    let after = await readState(page);
    const afterTarget = after.summaries[target.i];
    check(
      "单次展开：状态只翻转一次",
      afterTarget.expanded !== target.expanded,
      `${target.expanded} -> ${afterTarget.expanded}`,
    );
    check(
      "单次展开：scrollTop 无抖动",
      range(samples.map((s) => s.scrollTop)) <= 2,
      `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px`,
    );
    check(
      "单次展开：点击目标视口位置无抖动",
      range(
        samples
          .map((s) => s.targetTop)
          .filter((v) => typeof v === "number"),
      ) <= 2,
      `range=${range(
        samples
          .map((s) => s.targetTop)
          .filter((v) => typeof v === "number"),
      ).toFixed(1)}px`,
    );

    // 收起方向同样采样
    await sleep(320);
    state = await readState(page);
    const expandedTarget = state.summaries[target.i];
    await startSampler(page, SUMMARY_BUTTON, target.i);
    await click(page, SUMMARY_BUTTON, target.i);
    samples = await readSampler(page);
    after = await readState(page);
    check(
      "单次收起：状态只翻转一次",
      after.summaries[target.i].expanded !== expandedTarget.expanded,
      `${expandedTarget.expanded} -> ${after.summaries[target.i].expanded}`,
    );
    check(
      "单次收起：scrollTop 无抖动",
      range(samples.map((s) => s.scrollTop)) <= 2,
      `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px`,
    );
    check(
      "单次收起：点击目标视口位置无抖动",
      range(
        samples
          .map((s) => s.targetTop)
          .filter((v) => typeof v === "number"),
      ) <= 2,
      `range=${range(
        samples
          .map((s) => s.targetTop)
          .filter((v) => typeof v === "number"),
      ).toFixed(1)}px`,
    );

    // ── 2. 同一摘要三连击：只生效一次 ─────────────────────────────────
    await sleep(320);
    state = await readState(page);
    visible = state.summaries.filter((s) => s.visible);
    const rapidTarget = visible.find((s) => s.expanded === "false") ?? visible[0];
    const rapidBefore = rapidTarget.expanded;
    await startSampler(page, SUMMARY_BUTTON, rapidTarget.i);
    for (let i = 0; i < 3; i += 1) {
      await click(page, SUMMARY_BUTTON, rapidTarget.i);
      await sleep(25);
    }
    samples = await readSampler(page);
    after = await readState(page);
    check(
      "同摘要三连击：只生效一次",
      after.summaries[rapidTarget.i].expanded !== rapidBefore,
      `${rapidBefore} -> ${after.summaries[rapidTarget.i].expanded}`,
    );
    check(
      "同摘要三连击：scrollTop 无抖动",
      range(samples.map((s) => s.scrollTop)) <= 2,
      `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px`,
    );

    // ── 3. 两个不同摘要 25ms 连点：第二个必须被全局节流 ────────────────
    // 用靠前的两轮：前面的摘要没有被前两个 case 展开过，间距稳定在视口内；
    // 若从 13/14 取，前面刚展开的过程会把第二个摘要推到视口外。
    await sleep(320);
    await scrollToSummary(page, 4, 100);
    state = await readState(page);
    visible = state.summaries.filter((s) => s.visible);
    const pair = visible
      .filter((s) => s.expanded === "false")
      .slice(0, 2);
    check("跨折叠：至少两个摘要同时可见", pair.length === 2, `count=${pair.length}`);
    if (pair.length === 2) {
      const [a, b] = pair;
      const aBefore = a.expanded;
      const bBefore = b.expanded;
      await startSampler(page, SUMMARY_BUTTON, a.i);
      await click(page, SUMMARY_BUTTON, a.i);
      await sleep(25);
      await click(page, SUMMARY_BUTTON, b.i);
      samples = await readSampler(page);
      after = await readState(page);
      check(
        "跨折叠 25ms 连点：第一个生效",
        after.summaries[a.i].expanded !== aBefore,
        `${aBefore} -> ${after.summaries[a.i].expanded}`,
      );
      check(
        "跨折叠 25ms 连点：第二个被节流",
        after.summaries[b.i].expanded === bBefore,
        `${bBefore} -> ${after.summaries[b.i].expanded}`,
      );
      check(
        "跨折叠 25ms 连点：scrollTop 无抖动",
        range(samples.map((s) => s.scrollTop)) <= 2,
        `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px`,
      );
      // 窗口结束后恢复可点
      await sleep(320);
      await click(page, SUMMARY_BUTTON, b.i);
      await sleep(350);
      after = await readState(page);
      check(
        "节流窗口结束后：第二个恢复可点",
        after.summaries[b.i].expanded !== bBefore,
        `${bBefore} -> ${after.summaries[b.i].expanded}`,
      );
    }

    // ── 4. 长用户消息展开按钮连点：只生效一次 ─────────────────────────
    await page.evaluate(() => {
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      vp.scrollTop = 0;
    });
    await sleep(250);
    const longButtonIndex = await page.evaluate(() => {
      const buttons = [
        ...document.querySelectorAll('button[aria-label="Expand message"]'),
      ];
      if (buttons.length === 0) return -1;
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      const rect = vp.getBoundingClientRect();
      const visibleIndex = buttons.findIndex((b) => {
        const r = b.getBoundingClientRect();
        return r.top >= rect.top && r.bottom <= rect.bottom;
      });
      return visibleIndex >= 0 ? visibleIndex : 0;
    });
    check("长用户消息折叠按钮存在", longButtonIndex >= 0);
    if (longButtonIndex >= 0) {
      await startSampler(page, 'button[aria-label="Expand message"]', longButtonIndex);
      await click(page, 'button[aria-label="Expand message"]', longButtonIndex);
      await sleep(25);
      // 第一次点击后 aria-label 变为 Collapse message
      await click(page, 'button[aria-label="Collapse message"]', longButtonIndex);
      await sleep(25);
      await click(page, 'button[aria-label="Collapse message"]', longButtonIndex);
      samples = await readSampler(page);
      const expanded = await page.evaluate(
        (index) =>
          document
            .querySelectorAll('button[aria-label="Collapse message"]')
            [index]?.getAttribute("aria-expanded"),
        longButtonIndex,
      );
      check("长消息连点：只生效一次（保持展开）", expanded === "true", `expanded=${expanded}`);
      check(
        "长消息连点：scrollTop 无抖动",
        range(samples.map((s) => s.scrollTop)) <= 2,
        `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px`,
      );
    }

    // ── 5. 过程区思考触发器连点：只生效一次 ───────────────────────────
    // 先展开一个轮次摘要把过程面挂出来，等节流窗口结束再点思考
    await scrollToSummary(page, 14, 100);
    state = await readState(page);
    const processSummary = state.summaries.find((s) => s.visible);
    if (processSummary) {
      await click(page, SUMMARY_BUTTON, processSummary.i);
      await sleep(420);
      const triggerInfo = await page.evaluate((selector) => {
        const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
        const rect = vp.getBoundingClientRect();
        const triggers = [...vp.querySelectorAll(selector)];
        const index = triggers.findIndex((el) => {
          const r = el.getBoundingClientRect();
          return r.top >= rect.top && r.bottom <= rect.bottom;
        });
        return {
          index,
          count: triggers.length,
          expanded:
            index >= 0 ? triggers[index].getAttribute("aria-expanded") : null,
        };
      }, REASONING_TRIGGER);
      check(
        "过程区思考触发器可见",
        triggerInfo.index >= 0,
        `count=${triggerInfo.count}`,
      );
      if (triggerInfo.index >= 0) {
        await startSampler(page, REASONING_TRIGGER, triggerInfo.index);
        for (let i = 0; i < 3; i += 1) {
          await click(page, REASONING_TRIGGER, triggerInfo.index);
          await sleep(25);
        }
        samples = await readSampler(page);
        const expanded = await page.evaluate(
          ({ selector, index }) =>
            document.querySelectorAll(selector)[index]?.getAttribute(
              "aria-expanded",
            ),
          { selector: REASONING_TRIGGER, index: triggerInfo.index },
        );
        check(
          "思考三连击：只生效一次",
          expanded !== triggerInfo.expanded,
          `${triggerInfo.expanded} -> ${expanded}`,
        );
        check(
          "思考三连击：scrollTop 无抖动",
          range(samples.map((s) => s.scrollTop)) <= 2,
          `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px`,
        );
      }
    }

    // ── 5b. 工具组 / 工具行 / 产物折叠（种子第 1、2 轮带真实 toolCall 行）──
    const TOOL_GROUP_TRIGGER = '[data-slot="tool-group-trigger"]';
    const TOOL_ROW_TRIGGER =
      '[data-slot="aui_tool-row"] [data-slot="collapsible-trigger"]';
    const ARTIFACT_TRIGGER =
      '[data-slot="aui_artifact-fold"] [data-slot="collapsible-trigger"]';

    const findVisible = async (selector, requireExpanded) =>
      page.evaluate(
        ({ selector, requireExpanded }) => {
          const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
          const rect = vp.getBoundingClientRect();
          return [...document.querySelectorAll(selector)]
            .map((el, i) => {
              const r = el.getBoundingClientRect();
              return {
                i,
                top: r.top,
                expanded: el.getAttribute("aria-expanded"),
                visible: r.top >= rect.top && r.bottom <= rect.bottom,
              };
            })
            .find(
              (item) =>
                item.visible &&
                (!requireExpanded || item.expanded === requireExpanded),
            );
        },
        { selector, requireExpanded },
      );

    // 展开第 2 轮摘要，把 bash + read 的工作块挂出来
    await scrollToSummary(page, 1, 100);
    state = await readState(page);
    const toolSummary = state.summaries.find((s) => s.visible);
    check("工具组：轮次摘要可见", Boolean(toolSummary));
    if (toolSummary) {
      await click(page, SUMMARY_BUTTON, toolSummary.i);
      await sleep(500);
      const group = await findVisible(TOOL_GROUP_TRIGGER, "false");
      check("工具组：折叠组头可见", Boolean(group), JSON.stringify(group));
      if (group) {
        await startSampler(page, TOOL_GROUP_TRIGGER, group.i);
        await click(page, TOOL_GROUP_TRIGGER, group.i);
        samples = await readSampler(page);
        const afterGroup = await findVisible(TOOL_GROUP_TRIGGER);
        check(
          "工具组：单次展开生效",
          afterGroup?.expanded === "true",
          `${group.expanded} -> ${afterGroup?.expanded}`,
        );
        check(
          "工具组：展开 scrollTop 无抖动",
          range(samples.map((s) => s.scrollTop)) <= 2,
          `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px`,
        );
        // 组内工具行：连点只生效一次
        await sleep(400);
        const row = await findVisible(TOOL_ROW_TRIGGER, "false");
        check("工具行：行级折叠触发器可见", Boolean(row), JSON.stringify(row));
        if (row) {
          await startSampler(page, TOOL_ROW_TRIGGER, row.i, 1200);
          await click(page, TOOL_ROW_TRIGGER, row.i);
          await sleep(30);
          await click(page, TOOL_ROW_TRIGGER, row.i);
          await sleep(30);
          await click(page, TOOL_ROW_TRIGGER, row.i);
          samples = await readSampler(page);
          const afterRow = await page.evaluate(
            ({ selector, index }) =>
              document.querySelectorAll(selector)[index]?.getAttribute(
                "aria-expanded",
              ),
            { selector: TOOL_ROW_TRIGGER, index: row.i },
          );
          check(
            "工具行：三连击只生效一次",
            afterRow === "true",
            `${row.expanded} -> ${afterRow}`,
          );
          check(
            "工具行：连点 scrollTop 无抖动",
            range(samples.map((s) => s.scrollTop)) <= 2,
            `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px`,
          );
        }
      }
    }

    // 产物折叠组（第 1 轮 4 个 write 产物）：单次 + 连点
    await scrollToSummary(page, 0, 100);
    await page.evaluate(() => {
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      const fold = document.querySelector('[data-slot="aui_artifact-fold"]');
      if (!fold) return;
      const rect = vp.getBoundingClientRect();
      const docTop = fold.getBoundingClientRect().top + vp.scrollTop - rect.top;
      vp.scrollTop = Math.max(0, docTop - 120);
    });
    await sleep(200);
    await settleViewport(page);
    const artifactFold = await findVisible(ARTIFACT_TRIGGER, "false");
    check(
      "产物折叠：存在且默认收起",
      Boolean(artifactFold),
      JSON.stringify(artifactFold),
    );
    if (artifactFold) {
      await startSampler(page, ARTIFACT_TRIGGER, artifactFold.i);
      await click(page, ARTIFACT_TRIGGER, artifactFold.i);
      samples = await readSampler(page);
      const afterArtifact = await page.evaluate(
        ({ selector, index }) =>
          document.querySelectorAll(selector)[index]?.getAttribute(
            "aria-expanded",
          ),
        { selector: ARTIFACT_TRIGGER, index: artifactFold.i },
      );
      check(
        "产物折叠：单次展开生效",
        afterArtifact === "true",
        `${artifactFold.expanded} -> ${afterArtifact}`,
      );
      check(
        "产物折叠：展开 scrollTop 无抖动",
        range(samples.map((s) => s.scrollTop)) <= 2,
        `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px`,
      );
      // 连点三次：只生效一次（回到收起，不应来回翻）
      await sleep(320);
      const artifactFoldNow = await findVisible(ARTIFACT_TRIGGER, "true");
      if (artifactFoldNow) {
        await startSampler(page, ARTIFACT_TRIGGER, artifactFoldNow.i);
        for (let i = 0; i < 3; i += 1) {
          await click(page, ARTIFACT_TRIGGER, artifactFoldNow.i);
          await sleep(30);
        }
        samples = await readSampler(page);
        const afterRapid = await page.evaluate(
          ({ selector, index }) =>
            document.querySelectorAll(selector)[index]?.getAttribute(
              "aria-expanded",
            ),
          { selector: ARTIFACT_TRIGGER, index: artifactFold.i },
        );
        check(
          "产物折叠：三连击只生效一次",
          afterRapid === "false",
          `true -> ${afterRapid}`,
        );
        check(
          "产物折叠：连点 scrollTop 无抖动",
          range(samples.map((s) => s.scrollTop)) <= 2,
          `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px`,
        );
      }
    }

    // ── 6. AI 正在回复：滚到旧消息后开合 / 跨折叠连点 ─────────────────
    const stopButton = page.locator(
      'button[aria-label^="停止当前回复"]',
    );
    const sendFoldStream = async (text) => {
      await page.evaluate(() => {
        document.querySelector(".cm-content")?.focus?.();
      });
      await page.keyboard.type(text, { delay: 5 });
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => document.body.innerText.includes("流式思考步骤 1"),
        { timeout: 20_000 },
      );
      await stopButton.waitFor({ timeout: 10_000 });
    };

    const finishStream = async () => {
      await stopButton
        .waitFor({ state: "hidden", timeout: 15_000 })
        .catch(() => {});
      await sleep(700);
    };

    // 回复中场景用 app 新建的会话：seeded 历史会话的 provider 基座来自
    // 读取路径，mock 请求不会走同一条创建链路；新建会话与真实发送完全一致。
    await page
      .getByRole("button", { name: "新对话", exact: true })
      .first()
      .click();
    await page.waitForTimeout(1200);
    for (const round of [1, 2, 3, 4]) {
      await sendFoldStream(
        `E2E_FOLD_STREAM 预热第 ${round} 轮：沉淀带思考的历史。`,
      );
      await finishStream();
      check(
        `AI 会话：预热第 ${round} 轮完成`,
        (await stopButton.isVisible().catch(() => false)) === false,
      );
    }
    // 新会话的轮次摘要依赖历史耗时播种，本次运行先不刷新重进；用旧消息里的
    // 「思考」折叠作为开合目标（DOM 里已稳定存在，和用户回看时点的是同一类控件）。
    await sendFoldStream(
      "E2E_FOLD_STREAM 第 5 轮：回复中滚动旧消息并开合折叠。",
    );
    check("AI 回复中：运行态可见", await stopButton.isVisible().catch(() => false));

    const viewportCenter = await page.evaluate(() => {
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      const r = vp.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    });
    // 真实滚轮向上 = 用户明确接管滚动权，防止管理器把视口拉回回复区
    await page.mouse.move(viewportCenter.x, viewportCenter.y);
    await page.mouse.wheel(0, -2600);
    await sleep(150);
    await page.evaluate(() => {
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      vp.scrollTop = 0;
    });
    await sleep(200);
    await settleViewport(page);
    let triggers = await readTriggers(page);
    let oldTriggers = triggers.filter(
      (t) => t.visible && t.expanded === "false",
    );
    check(
      "AI 回复中：旧消息思考折叠可见",
      oldTriggers.length >= 1,
      `visible=${oldTriggers.length} total=${triggers.length}`,
    );
    if (oldTriggers.length >= 1) {
      const runningFold = oldTriggers[0];
      await startSampler(page, REASONING_TRIGGER, runningFold.i);
      await click(page, REASONING_TRIGGER, runningFold.i);
      samples = await readSampler(page);
      triggers = await readTriggers(page);
      check(
        "AI 回复中：旧消息思考折叠可开",
        triggers[runningFold.i]?.expanded !== runningFold.expanded,
        `${runningFold.expanded} -> ${triggers[runningFold.i]?.expanded}`,
      );
      check(
        "AI 回复中：旧消息开合 scrollTop 无抖动",
        range(samples.map((s) => s.scrollTop)) <= 2,
        `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px`,
      );
      check(
        "AI 回复中：旧消息点击目标无抖动",
        range(
          samples
            .map((s) => s.targetTop)
            .filter((v) => typeof v === "number"),
        ) <= 2,
        `range=${range(
          samples
            .map((s) => s.targetTop)
            .filter((v) => typeof v === "number"),
        ).toFixed(1)}px`,
      );
    }

    // 回复中跨折叠连点：第二个必须被全局节流。
    // 先把上一个 case 展开的思考收起，恢复两条折叠同时在视口内的间距。
    await sleep(320);
    if (oldTriggers.length >= 1) {
      await click(page, REASONING_TRIGGER, oldTriggers[0].i);
      await sleep(320);
    }
    await page.evaluate(() => {
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      vp.scrollTop = 0;
    });
    await sleep(200);
    await settleViewport(page);
    triggers = await readTriggers(page);
    const runningPair = triggers
      .filter((t) => t.visible && t.expanded === "false")
      .slice(0, 2);
    check(
      "AI 回复中：两个思考折叠同时可见（跨折叠）",
      runningPair.length === 2,
      `count=${runningPair.length}`,
    );
    if (runningPair.length === 2) {
      const [a, b] = runningPair;
      const aBefore = a.expanded;
      const bBefore = b.expanded;
      await startSampler(page, REASONING_TRIGGER, a.i);
      await click(page, REASONING_TRIGGER, a.i);
      await sleep(25);
      await click(page, REASONING_TRIGGER, b.i);
      samples = await readSampler(page);
      triggers = await readTriggers(page);
      check(
        "AI 回复中：跨折叠连点第一个生效",
        triggers[a.i]?.expanded !== aBefore,
        `${aBefore} -> ${triggers[a.i]?.expanded}`,
      );
      check(
        "AI 回复中：跨折叠连点第二个被节流",
        triggers[b.i]?.expanded === bBefore,
        `${bBefore} -> ${triggers[b.i]?.expanded}`,
      );
      check(
        "AI 回复中：跨折叠连点 scrollTop 无抖动",
        range(samples.map((s) => s.scrollTop)) <= 2,
        `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px`,
      );
    }

    // 等第一轮结束，确认运行态收起后没有残留锁
    await stopButton
      .waitFor({ state: "hidden", timeout: 15_000 })
      .catch(() => {});
    await sleep(600);
    check(
      "AI 回复结束：运行态已退出",
      (await stopButton.isVisible().catch(() => false)) === false,
    );

    // ── 7. 新一轮流式：从底部跟随到收尾自动收起，检查单帧大跳 ─────────
    const completeBefore = await readState(page);
    await sendFoldStream(
      "E2E_FOLD_STREAM 第 6 轮：从底部跟随时检查收尾自动收起。",
    );
    await page.evaluate(() => {
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      vp.scrollTop = vp.scrollHeight;
    });
    await sleep(200);
    await settleViewport(page);
    // 只采样收尾窗口：等正文最后一块出现，再盯住这块文本的位置。
    // 它比「最后一个 assistant 容器」稳定——收尾时消息会从 full 拆成
    // process/answer 两个容器，容器本身会重挂。
    await page.waitForFunction(
      () => document.body.innerText.includes("流式回答 12"),
      { timeout: 15_000 },
    );
    await startSampler(page, "", 0, 2500, false, "流式回答 12");
    await stopButton
      .waitFor({ state: "hidden", timeout: 15_000 })
      .catch(() => {});
    await sleep(800);
    samples = await readSampler(page);
    const steps = samples
      .slice(1)
      .map((s, i) => Math.abs(s.scrollTop - samples[i].scrollTop))
      .filter((v) => Number.isFinite(v));
    const maxStep = steps.length > 0 ? Math.max(...steps) : 0;
    // 贴底跟随流式增长时 scrollTop 只会增大；出现明显回退说明是折叠收缩
    // 把浏览器夹取打进来，才是「自动收起」造成的抖动。
    const dropDetails = samples
      .slice(1)
      .map((s, i) => ({
        delta: s.scrollTop - samples[i].scrollTop,
        t: s.t,
        before: samples[i].scrollTop,
        after: s.scrollTop,
        running: s.running,
      }))
      .filter((d) => Number.isFinite(d.delta) && d.delta < 0);
    const worstDrop = dropDetails.reduce(
      (worst, d) => (d.delta < (worst?.delta ?? 0) ? d : worst),
      null,
    );
    const maxDrop = worstDrop ? -worstDrop.delta : 0;
    const lastRunningIndex = samples.reduce(
      (last, sample, i) => (sample.running ? i : last),
      -1,
    );
    const postWindow = samples.slice(Math.max(0, lastRunningIndex - 1));
    const postCompletionSteps = postWindow
      .slice(1)
      .map((s, i) => Math.abs(s.scrollTop - postWindow[i].scrollTop))
      .filter((v) => Number.isFinite(v));
    const maxPostStep =
      postCompletionSteps.length > 0 ? Math.max(...postCompletionSteps) : 0;
    // scrollTop 在贴底收缩时本来就会跟着 max 下降；判断抖动要看**可视内容**
    // 的位置有没有跳。这里取最后一条 assistant 正文的底边作为阅读锚点。
    const targetBottoms = samples
      .map((s) => s.targetBottom)
      .filter((v) => typeof v === "number");
    const targetBottomRange = range(targetBottoms);
    const jump = await page.evaluate(() => window.__foldJitterLastJump);
    check(
      "流式收尾：可视内容位置无抖动（自动收起）",
      targetBottomRange <= 2,
      `targetBottomRange=${targetBottomRange.toFixed(1)}px maxDrop=${maxDrop.toFixed(1)}px maxStep=${maxStep.toFixed(1)}px maxPostStep=${maxPostStep.toFixed(1)}px` +
        (worstDrop
          ? ` worstDrop@${worstDrop.t.toFixed(0)}ms ${worstDrop.before.toFixed(0)}->${worstDrop.after.toFixed(0)} running=${worstDrop.running}`
          : "") +
        (jump ? ` jump=${JSON.stringify(jump)}` : ""),
    );
    const completeAfter = await readState(page);
    const bottomSlack =
      completeAfter.scrollHeight -
      completeAfter.clientHeight -
      completeAfter.scrollTop;
    check(
      "流式收尾：仍贴底",
      bottomSlack <= 8,
      `slack=${bottomSlack}px`,
    );

    // ── 8. 回复结束后：用户立刻滚回旧消息再开合 ───────────────────────
    // 收尾后马上用真实滚轮向上（和用户动作一致，明确接管滚动权），
    // 再验证折叠开合不被收尾遗留的延后写入拽回底部。
    await sleep(300);
    await page.mouse.move(viewportCenter.x, viewportCenter.y);
    await page.mouse.wheel(0, -2000);
    await sleep(150);
    await page.evaluate(() => {
      const vp = document.querySelector('[data-slot="aui_thread-viewport"]');
      vp.scrollTop = 0;
    });
    await sleep(200);
    await settleViewport(page);
    triggers = await readTriggers(page);
    const postTriggers = triggers.filter(
      (t) => t.visible && t.expanded === "false",
    );
    if (postTriggers.length >= 1) {
      const post = postTriggers[0];
      await startSampler(page, REASONING_TRIGGER, post.i);
      await click(page, REASONING_TRIGGER, post.i);
      samples = await readSampler(page);
      triggers = await readTriggers(page);
      check(
        "回复结束后：折叠可开",
        triggers[post.i]?.expanded !== post.expanded,
        `${post.expanded} -> ${triggers[post.i]?.expanded}`,
      );
      const postJump = await page.evaluate(
        () => window.__foldJitterLastJump,
      );
      check(
        "回复结束后：scrollTop 无抖动",
        range(samples.map((s) => s.scrollTop)) <= 2,
        `range=${range(samples.map((s) => s.scrollTop)).toFixed(1)}px` +
          (postJump ? ` jump=${JSON.stringify(postJump)}` : ""),
      );
    }

    // ── 9. 子智能体面板：Task 委派 → 段摘要/过程折叠 ────────────────────
    await sendFoldStream("E2E_FOLD_TASK 派 Explorer 检查折叠稳定性。");
    // Task 行：主文本是 Explorer（primaryAsLink），点它打开子智能体标签
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('[data-slot="aui_tool-row"]')].some((row) =>
          /Explorer/.test(row.innerText || ""),
      ),
      { timeout: 20_000 },
    );
    // 等 Task 收尾（父会话出现完成文案），面板里才有一整段可折叠内容
    await page.waitForFunction(
      () => document.body.innerText.includes("父会话完成"),
      { timeout: 25_000 },
    );
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('[data-slot="aui_tool-row"]')].find(
        (el) => /Explorer/.test(el.innerText || ""),
      );
      if (!row) return;
      const link =
        row.querySelector('span[title]') ??
        [...row.querySelectorAll("span")].find((el) =>
          /Explorer/.test(el.innerText || ""),
        );
      link?.click();
    });
    await sleep(800);
    const subagentSummary = '[data-slot="aui_subagent-turn-summary"] button';
    const hasSummary = await page.evaluate(
      (selector) => document.querySelectorAll(selector).length > 0,
      subagentSummary,
    );
    check("子智能体面板：段摘要折叠存在", hasSummary);
    if (hasSummary) {
      await sleep(300);
      const subBefore = await page.evaluate(
        (selector) => document.querySelectorAll(selector)[0]?.getAttribute("aria-expanded"),
        subagentSummary,
      );
      await startSampler(page, subagentSummary, 0, 900);
      await click(page, subagentSummary, 0);
      samples = await readSampler(page);
      await sleep(300);
      const subAfter = await page.evaluate(
        (selector) => document.querySelectorAll(selector)[0]?.getAttribute("aria-expanded"),
        subagentSummary,
      );
      check(
        "子智能体面板：段摘要单次展开生效",
        subAfter !== subBefore,
        `${subBefore} -> ${subAfter}`,
      );
      check(
        "子智能体面板：展开时标题位置无抖动",
        range(
          samples.map((s) => s.targetTop).filter((v) => typeof v === "number"),
        ) <= 2,
        `range=${range(
          samples.map((s) => s.targetTop).filter((v) => typeof v === "number"),
        ).toFixed(1)}px`,
      );

      // 段过程区：思考试对着段内的过程折叠再测一次连点节流
      await sleep(320);
      const subAfterCollapse = await page.evaluate(
        (selector) => document.querySelectorAll(selector)[0]?.getAttribute("aria-expanded"),
        subagentSummary,
      );
      const subRapidPromise = startSampler(page, subagentSummary, 0, 900);
      for (let i = 0; i < 3; i += 1) {
        await click(page, subagentSummary, 0);
        await sleep(30);
      }
      samples = await readSampler(page);
      await sleep(300);
      const subRapidAfter = await page.evaluate(
        (selector) => document.querySelectorAll(selector)[0]?.getAttribute("aria-expanded"),
        subagentSummary,
      );
      check(
        "子智能体面板：段摘要三连击只生效一次",
        subRapidAfter !== subAfterCollapse,
        `${subAfterCollapse} -> ${subRapidAfter}`,
      );
      check(
        "子智能体面板：连点时标题位置无抖动",
        range(
          samples.map((s) => s.targetTop).filter((v) => typeof v === "number"),
        ) <= 2,
        `range=${range(
          samples.map((s) => s.targetTop).filter((v) => typeof v === "number"),
        ).toFixed(1)}px`,
      );
    }

    await page.screenshot({ path: join(shotsDir, "final.png") });
  } catch (error) {
    failures.push({ name: "E2E 执行异常", detail: String(error?.stack ?? error) });
    console.error(`[fail] E2E 执行异常\n${error?.stack ?? error}`);
    if (page) {
      await page
        .screenshot({ path: join(shotsDir, "failure.png") })
        .catch(() => {});
    }
  } finally {
    await app.close().catch(() => {});
    await new Promise((resolveClose) => mock.server.close(resolveClose)).catch(
      () => {},
    );
    stopDevServer();
  }

  if (errors.length > 0) {
    console.warn(`[e2e] renderer errors (${errors.length}):`);
    for (const error of errors.slice(0, 5)) console.warn(`  ${error}`);
  }

  const report = {
    ok: failures.length === 0,
    results,
    failures,
    rendererErrors: errors,
    dataDir,
  };
  writeFileSync(join(dataDir, "result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  if (failures.length === 0 && !keep) {
    rmSync(dataDir, { recursive: true, force: true });
  } else {
    console.log(`[e2e] artifacts kept at ${dataDir}`);
  }
  process.exitCode = failures.length === 0 ? 0 : 1;
}

await main();

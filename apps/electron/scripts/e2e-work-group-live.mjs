#!/usr/bin/env node
/**
 * 工作块运行态 E2E（沙箱数据 + 真实 Electron 渲染层 + 本地 mock 模型）：
 *   node apps/electron/scripts/e2e-work-group-live.mjs
 *   或 bun run --filter kova-electron-main e2e:work-group
 *
 * 场景：mock 逐轮下发「思考 → bash」三步，最后思考 + 正文收尾。一轮 assistant
 * 步骤全合并成同一条消息，所以这三步全落进同一个工作块（tool-group），正好复现
 * 「走一步整块闪一下」的现场。全程 rAF 逐帧采样，判定四件事：
 *
 *  1. 入场动画不重播：`[data-live="true"] .aui-tool-row/.aui-reasoning-root`
 *     命中组内全部行，data-live 一旦 false→true 翻转，已就位的行会整块重播；
 *  2. data-live 不在两步之间翻转（旧实现按「组内还有没有 running 成员」判，
 *     工具跑完、下一个还没落盘的窗口会归零）；
 *  3. 组头文案不回退：不出现「已思考…」之后又退回「思考…」的采样；
 *  4. 思考 → 首个工具不重挂：首个工具落盘时的思考行节点必须原地复用
 *     （旧实现此时才挂出组壳，整棵子树重挂），同时组头带思考计数。
 *
 * 隔离：mkdtemp 的 KOVA_DATA_DIR；同时设 KOVA_CREDENTIALS_FILE，
 * 避免桌面启动重建用户级共享凭据镜像。provider/模型由 seed 脚本写入。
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
  for (let i = 0; i < 180; i += 1) {
    if (await reachable()) {
      console.log("[e2e] next dev ready");
      return;
    }
    await sleep(1000);
  }
  throw new Error(`next dev did not become reachable at ${devUrl} within 180s`);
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

/**
 * 逐帧采样工作块：入场动画是否重播、data-live 是否翻转、组头文案是否回退、
 * 首个工具落盘前的思考行是否原地复用。全部记在 window.__wg 上，结束后回读。
 */
async function startSampler(page) {
  await page.evaluate(() => {
    const state = {
      frames: 0,
      restarts: [],
      liveFlips: [],
      doneRegressions: 0,
      seeSaw: [],
      sawBare: false,
      sawGhost: false,
      firstToolRows: null,
      firstToolCount: 0,
      stopped: false,
      reduce:
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? null,
      animNames: new Set(),
    };
    window.__wg = state;
    const animSeen = new WeakMap();
    const liveSeen = new WeakMap();
    const headerDone = new WeakMap();
    const tick = () => {
      const roots = [...document.querySelectorAll('[data-slot="tool-group-root"]')];
      for (const root of roots) {
        const live = root.getAttribute("data-live");
        const variant = root.getAttribute("data-variant");
        if (variant === "bare") state.sawBare = true;
        if (variant === "ghost") state.sawGhost = true;

        const prevLive = liveSeen.get(root);
        if (prevLive !== undefined && prevLive !== live) {
          state.liveFlips.push({ t: Math.round(performance.now()), from: prevLive, to: live });
        }
        liveSeen.set(root, live);

        const text = root.querySelector('[data-slot="tool-group-trigger"]')?.innerText ?? "";
        if (text) {
          const done = text.includes("已");
          const prev = headerDone.get(root);
          // 「已…」之后又退回非「已…」= 组头文案在两步之间来回翻
          if (prev === true && done === false) {
            state.doneRegressions += 1;
            state.seeSaw.push({ t: Math.round(performance.now()), text: text.slice(0, 40) });
          }
          headerDone.set(root, done);
        }

        for (const row of root.querySelectorAll(
          ".aui-tool-row, .aui-reasoning-root",
        )) {
          for (const anim of row.getAnimations?.() ?? []) {
            if (anim.animationName) state.animNames.add(anim.animationName);
            const now = Number(anim.currentTime ?? 0);
            const prevMax = animSeen.get(row) ?? -1;
            // 行已播过（超过延迟+一小段）又从头开始 = 入场动画重播
            if (prevMax > 200 && now + 150 < prevMax) {
              state.restarts.push({
                t: Math.round(performance.now()),
                row: (row.innerText || "").slice(0, 24),
                before: Math.round(prevMax),
                now: Math.round(now),
              });
            }
            animSeen.set(row, Math.max(prevMax, now));
          }
        }

        // 首个工具行落盘的那一帧：记住此刻的思考行节点，收尾时校验仍在文档里
        if (!state.firstToolRows && root.querySelector('[data-slot="aui_tool-row"]')) {
          state.firstToolRows = [...root.querySelectorAll(".aui-reasoning-root")];
          state.firstToolCount = state.firstToolRows.length;
        }
      }
      state.frames += 1;
      if (!state.stopped) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function readSampler(page) {
  return page.evaluate(() => {
    const state = window.__wg;
    if (!state) return null;
    state.stopped = true;
    const rows = state.firstToolRows ?? [];
    return {
      frames: state.frames,
      restarts: state.restarts,
      liveFlips: state.liveFlips,
      doneRegressions: state.doneRegressions,
      seeSaw: state.seeSaw,
      sawBare: state.sawBare,
      sawGhost: state.sawGhost,
      firstToolCount: state.firstToolCount,
      reduce: state.reduce,
      animNames: [...(state.animNames ?? [])],
      // 首个工具落盘时的思考行是否还是同一批节点（true = 没重挂）
      firstToolRowsAlive: rows.length > 0 ? rows.every((el) => el.isConnected) : false,
    };
  });
}

/** 收尾后的组头文案 + 组内行数（思考 / 工具） */
async function readFinalGroup(page) {
  return page.evaluate(() => {
    const roots = [...document.querySelectorAll('[data-slot="tool-group-root"]')];
    const root = roots.at(-1);
    if (!root) return null;
    const text = root.querySelector('[data-slot="tool-group-trigger"]')?.innerText ?? "";
    // 组头的读数走里程表数字：innerText 里同一处会出现两遍（滚动位的当前/下一列），
    // 所以只取类别词后面的第一个数字
    const num = (re) => {
      const m = text.replace(/\s+/g, " ").match(re);
      return m ? Number(m[1]) : null;
    };
    return {
      text: text.replace(/\s+/g, " ").trim(),
      live: root.getAttribute("data-live"),
      variant: root.getAttribute("data-variant"),
      thinkCount: num(/思考[^\d]*(\d+)/),
      terminalCount: num(/执行[^\d]*(\d+)/),
      reasoningRows: root.querySelectorAll(".aui-reasoning-root").length,
      toolRows: root.querySelectorAll('[data-slot="aui_tool-row"]').length,
    };
  });
}

async function main() {
  checkPrereqs();
  ensureElectronMain();
  await ensureDevServer();

  const dataDir = mkdtempSync(join(tmpdir(), "kova-work-group-"));
  const shotsDir = join(dataDir, "shots");
  mkdirSync(shotsDir, { recursive: true });
  const mock = await startMockOpenAI({ log: (line) => console.log(line) });
  console.log(`[e2e] mock OpenAI: ${mock.baseUrl}`);
  execFileSync(
    bunBin,
    [join(scriptDir, "e2e-work-group-seed.ts"), dataDir, mock.baseUrl],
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
  let stopAutoApprove = false;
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

    // 新会话（与真实发送同一条链路），等输入框可聚焦
    await page
      .getByRole("button", { name: "新对话", exact: true })
      .first()
      .click();
    await page.waitForTimeout(1200);

    await startSampler(page);
    // 兜底自动批准：默认档已是「自动执行」，若某些环境仍弹审批/「完全访问」
    // 提示就顺手点掉——审批交互不在本用例断言范围，卡住就采不到运行窗口
    const autoApprove = (async () => {
      while (!stopAutoApprove) {
        await sleep(400);
        const approve = page.getByRole("button", { name: "批准", exact: true }).first();
        if (await approve.isVisible().catch(() => false)) {
          await approve.click().catch(() => {});
        }
        const fullAccess = page
          .getByRole("button", { name: "开启完全访问" })
          .first();
        if (await fullAccess.isVisible().catch(() => false)) {
          await fullAccess.click().catch(() => {});
        }
      }
    })();
    await page.evaluate(() => {
      document.querySelector(".cm-content")?.focus?.();
    });
    await page.keyboard.type("E2E_WORK_GROUP 三步工具验证工作块运行态。", {
      delay: 5,
    });
    await page.keyboard.press("Enter");

    // 运行态真的起来了：轮次摘要行（「工作中…」）先出现。过程区默认收起，
    // 不展开的话组内行根本不在 DOM 里，两步之间的重播也就无从采样——所以
    // 这里一边等一边点开，直到工作块根节点真的挂出来。
    await page.waitForSelector('[data-slot="aui_turn-summary"]', {
      timeout: 30_000,
    });
    let groupVisible = false;
    for (let i = 0; i < 40 && !groupVisible; i += 1) {
      await page.evaluate(() => {
        const button = document.querySelector(
          '[data-slot="aui_turn-summary"] button',
        );
        if (button && button.getAttribute("aria-expanded") !== "true") {
          button.click();
        }
      });
      await sleep(120);
      groupVisible = await page.evaluate(
        () => !!document.querySelector('[data-slot="tool-group-root"]'),
      );
    }
    check("运行中展开过程面板（组内行可见）", groupVisible);

    // 跑到收尾：正文最后一句 + 停止按钮消失
    await page.waitForFunction(
      () => document.body.innerText.includes("E2E_WORK_GROUP_DONE"),
      { timeout: 60_000 },
    );
    const stopButton = page.locator('button[aria-label^="停止当前回复"]');
    await stopButton.waitFor({ state: "hidden", timeout: 30_000 }).catch(() => {});
    await sleep(800);
    stopAutoApprove = true;
    await autoApprove.catch(() => {});

    const sampled = await readSampler(page);
    const final = await readFinalGroup(page);
    await page.screenshot({ path: join(shotsDir, "final.png") });

    check("采样覆盖了运行窗口", (sampled?.frames ?? 0) > 120, `frames=${sampled?.frames}`);
    check("采到工作块组头", Boolean(final), JSON.stringify(final));

    // 1. 入场动画不重播（「整块闪一下」的直接指纹）。先确认该环境确实在播这条
    //    动画，否则这条断言等于空转（reduced-motion 下动画整条不生效）
    check(
      "入场动画在该环境生效（非 reduced-motion）",
      (sampled?.animNames ?? []).includes("step-arrive"),
      `reduce=${sampled?.reduce} anims=${(sampled?.animNames ?? []).join(",")}`,
    );
    check(
      "已就位行不重播入场动画",
      (sampled?.restarts.length ?? 1) === 0,
      `restarts=${sampled?.restarts.length}${sampled?.restarts.length ? " first=" + JSON.stringify(sampled.restarts[0]) : ""}`,
    );

    // 2. data-live 不在两步之间翻转（只允许 mount 后首次 true，以及结束时 true→false）
    const liveOn = (sampled?.liveFlips ?? []).filter((f) => f.to === "true");
    check(
      "data-live 不在两步之间翻转",
      liveOn.length === 0,
      `false→true 次数=${liveOn.length}` +
        (liveOn.length ? ` first=${JSON.stringify(liveOn[0])}` : ""),
    );

    // 3. 组头文案不回退（不出现「已…」后又退回非「已…」）
    check(
      "组头文案不回退",
      (sampled?.doneRegressions ?? 1) === 0,
      `regressions=${sampled?.doneRegressions}${sampled?.seeSaw?.length ? " first=" + JSON.stringify(sampled.seeSaw[0]) : ""}`,
    );

    // 4. 思考 → 首个工具：同一批思考行节点原地复用（bare 形态不重挂子树）
    check(
      "思考段在首个工具落盘后原地复用",
      Boolean(sampled?.firstToolRowsAlive) && (sampled?.firstToolCount ?? 0) >= 1,
      `rows=${sampled?.firstToolCount} alive=${sampled?.firstToolRowsAlive} bare=${sampled?.sawBare} ghost=${sampled?.sawGhost}`,
    );
    check(
      "思考→工具经历了 bare→ghost（无组头阶段存在）",
      Boolean(sampled?.sawBare) && Boolean(sampled?.sawGhost),
      `bare=${sampled?.sawBare} ghost=${sampled?.sawGhost}`,
    );

    // 5. 组头带思考计数，且与块内思考行数一致
    check(
      "组头带思考计数",
      typeof final?.thinkCount === "number" && final.thinkCount >= 1,
      `text=${JSON.stringify(final?.text)}`,
    );
    check(
      "思考计数与块内思考行数一致",
      Boolean(final) && final.thinkCount === final.reasoningRows,
      `header=${final?.thinkCount} rows=${final?.reasoningRows}`,
    );
    check(
      "工具计数与块内工具行数一致",
      Boolean(final) && final.terminalCount === final.toolRows,
      `header=${final?.terminalCount} rows=${final?.toolRows}`,
    );

    // 6. 收尾后运行态退出
    check(
      "收尾后 data-live 退出",
      final?.live === "false",
      `live=${final?.live} variant=${final?.variant}`,
    );
  } catch (error) {
    failures.push({ name: "E2E 执行异常", detail: String(error?.stack ?? error) });
    console.error(`[fail] E2E 执行异常\n${error?.stack ?? error}`);
    if (page) {
      await page
        .screenshot({ path: join(shotsDir, "failure.png") })
        .catch(() => {});
    }
  } finally {
    stopAutoApprove = true;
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

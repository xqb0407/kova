#!/usr/bin/env node
/**
 * 状态胶囊大数据量压测 e2e（隔离数据目录 + 真实 Electron 渲染层/sidecar）。
 *
 *   node apps/electron/scripts/e2e-task-capsules-stress.mjs
 *
 * 不真正跑 3000 个模型回合：先用正常 UI 发一句建会话，关闭应用后在会话
 * transcript 追加 300 轮合成历史（每轮 5 个 Task 委派 + 5 个 bash 后台命令，
 * 共 3000 条工具记录 = 1500 子智能体 + 1500 后台命令）+ 满额 50 条 todo 快照，
 * 再重启打开该会话验证：
 *  1. 胶囊计数：进度 25/50、后台 已结束（3050 条记录汇总）；
 *  2. 后台一级菜单：子智能体 0/1500、后台命令 0/1500；
 *  3. 二级列表：1500 行全渲染（历史重建、无重复）、可滚动、首尾条目可见；
 *  4. 进度 popover：50 行满额；
 *  5. 渲染层无报错（含 React「Maximum update depth exceeded」回归）；
 *  6. 记录各步耗时（宽松上限，防明显劣化）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
const devUrl = process.env.KOVA_DEV_URL ?? "http://localhost:3000";
const keep = process.env.KEEP === "1";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (message) => {
  throw new Error(message);
};
const assert = (cond, message) => {
  if (!cond) fail(message);
};

const TURNS = 300;
const PER_TURN_TASKS = 5;
const PER_TURN_BG = 5;
const SUBAGENTS = TURNS * PER_TURN_TASKS; // 1500
const BG_COMMANDS = TURNS * PER_TURN_BG; // 1500
const TODO_COUNT = 50;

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

/* ------------------------------- mock 模型 ------------------------------- */

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
};

function startMockProvider() {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        body = { raw };
      }
      requests.push(body);
      const model = typeof body.model === "string" ? body.model : "mock-model";
      const id = `chatcmpl-${requests.length}`;
      const chunk = (delta, finish) => ({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(
        `data: ${JSON.stringify(
          chunk({ role: "assistant", content: "STRESS_SEED_READY" }, null),
        )}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify(
          chunk(
            {},
            "stop",
          ),
        )}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
      resolvePromise({ server, baseUrl, requests });
    });
  });
}

/* -------------------------------- 应用启动 -------------------------------- */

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
  fail(`next dev did not become reachable at ${devUrl} within 180s`);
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
  if (existsSync(join(electronDir, "dist", "main.cjs"))) return;
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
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
      KOVA_NO_CRASH_DIALOG: "1",
    },
    timeout: 60_000,
  });
  const page = await app.firstWindow({ timeout: 60_000 });
  const consoleErrors = [];
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300));
  });
  page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`));
  await page.waitForLoadState("domcontentloaded");
  await sleep(1800);
  await page.evaluate(() => {
    try {
      localStorage.setItem("onboarding.completed.v1", "1");
      const raw = localStorage.getItem("ui.prefs");
      const prefs = raw ? JSON.parse(raw) : {};
      localStorage.setItem("ui.prefs", JSON.stringify({ ...prefs, locale: "zh" }));
    } catch {
      /* 隐私模式 */
    }
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(2500);
  try {
    await page.getByRole("button", { name: "知道了", exact: true }).click({ timeout: 1200 });
    await sleep(400);
  } catch {
    /* 未弹 */
  }
  return { app, page, consoleErrors };
}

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

async function injectMockModel(page, baseUrl) {
  const added = await piRequest(page, {
    type: "add_custom_provider",
    name: "mock",
    baseUrl,
    apiKey: "test-key",
    api: "openai-chat",
    models: [{ id: "mock-model", name: "Mock Model", contextWindow: 200_000, maxTokens: 8_192 }],
  });
  assert(added?.provider, "mock provider injection failed");
  await piRequest(page, { type: "set_model", provider: added.provider, modelId: "mock-model" });
  return added;
}

async function sendPrompt(page, text) {
  await page.evaluate(() => {
    const cm = document.querySelector(".cm-content");
    if (cm instanceof HTMLElement) cm.focus();
  });
  await page.waitForTimeout(300);
  const editor = page.locator(".cm-content").first();
  if ((await editor.count()) > 0) await editor.click();
  else await page.locator('[contenteditable="true"]').first().click();
  await page.keyboard.type(text, { delay: 12 });
  await page.waitForTimeout(300);
  await page.keyboard.press("Enter");
}

/* ------------------------------ 合成 3000 条记录 ------------------------------ */

/** 往会话 transcript 追加 300 轮工具记录 + 50 条 todo 快照（seq 连续） */
function seedTranscript(dataDir) {
  const sessionsDir = join(dataDir, "sessions");
  const files = readdirSync(sessionsDir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => ({ name, path: join(sessionsDir, name), mtime: statSync(join(sessionsDir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  assert(files.length > 0, "no seeded session transcript found");
  const file = files[0].path;
  const sessionId = files[0].name.replace(/\.jsonl$/, "");
  let maxSeq = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (typeof row.seq === "number") maxSeq = Math.max(maxSeq, row.seq);
    } catch {
      /* skip */
    }
  }
  let seq = maxSeq;
  const now = Date.now();
  const lines = [];
  const push = (row) => lines.push(JSON.stringify(row));

  for (let t = 0; t < TURNS; t += 1) {
    const turnMs = now - (TURNS - t) * 1000;
    // user 行（一轮的边界：message-window 只渲染最近 8 轮）
    push({
      type: "message",
      seq: ++seq,
      agent: {
        role: "user",
        content: [{ type: "text", text: `压测轮次 ${t + 1}` }],
        timestamp: turnMs,
      },
    });
    const content = [];
    const results = [];
    for (let i = 0; i < PER_TURN_TASKS; i += 1) {
      const n = t * PER_TURN_TASKS + i + 1;
      const id = `call_stress_t_${n}`;
      const hex = n.toString(16).padStart(8, "0");
      content.push({
        type: "toolCall",
        id,
        name: "Task",
        arguments: {
          agent: "explorer",
          description: `stress-sub-${n}`,
          task: "stress noop",
        },
      });
      results.push({
        type: "message",
        agent: {
          role: "toolResult",
          toolCallId: id,
          toolName: "Task",
          content: [
            {
              type: "text",
              text: `Delegation ${hex} started: the Explorer subagent is working in the background (stress-sub-${n}).`,
            },
          ],
          isError: false,
          timestamp: turnMs + 20,
        },
      });
    }
    for (let i = 0; i < PER_TURN_BG; i += 1) {
      const n = t * PER_TURN_BG + i + 1;
      const id = `call_stress_b_${n}`;
      content.push({
        type: "toolCall",
        id,
        name: "bash",
        arguments: { command: `echo stress-bg-${n}`, runInBackground: true },
      });
      results.push({
        type: "message",
        agent: {
          role: "toolResult",
          toolCallId: id,
          toolName: "bash",
          content: [
            {
              type: "text",
              text: `Started in background (task ${n}). The process keeps running across turns and is NOT killed when this turn is cancelled. Use task_output with taskId=${n} to read collected output and check status.`,
            },
          ],
          isError: false,
          timestamp: turnMs + 25,
        },
      });
    }
    push({
      type: "message",
      seq: ++seq,
      agent: {
        role: "assistant",
        content,
        timestamp: turnMs + 10,
      },
    });
    for (const row of results) {
      row.seq = ++seq;
      push(row);
    }
  }

  const tasks = Array.from({ length: TODO_COUNT }, (_, i) => {
    const id = i + 1;
    const status = id <= 25 ? "completed" : id === 26 ? "in_progress" : "pending";
    return {
      id,
      subject: `压测任务项 ${id}`,
      status,
      priority: id % 3 === 0 ? "high" : id % 3 === 1 ? "medium" : "low",
      ...(id === 26 ? { activeForm: "正在处理压测任务项 26" } : {}),
    };
  });
  push({
    type: "todos",
    tasks,
    nextId: TODO_COUNT + 1,
    updatedAt: now,
  });

  appendFileSync(file, lines.join("\n") + "\n");
  return { sessionId, lastSeq: seq, rows: lines.length };
}

/* --------------------------------- 主流程 --------------------------------- */

async function run() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) fail("bun not found as an absolute path (set BUN_BIN)");
  await ensureDevServer();
  ensureElectronMain();

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-capsule-stress-data-"));
  const shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-capsule-stress-shots-"));
  let shotIndex = 0;
  const shot = async (page, name) => {
    shotIndex += 1;
    await page.screenshot({
      path: join(shotsDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`),
    });
  };

  const mock = await startMockProvider();
  console.log(`[e2e] data: ${dataDir}`);
  console.log(`[e2e] shots: ${shotsDir}`);
  console.log(`[e2e] mock: ${mock.baseUrl}`);

  let app = null;
  let ok = false;
  try {
    // ---- 1) 正常建一个会话（拿到索引行 + transcript 文件） ----
    let launched = await launch(dataDir);
    app = launched.app;
    let page = launched.page;
    await injectMockModel(page, mock.baseUrl);
    await sleep(800);
    try {
      await page.getByText("请选择模型", { exact: true }).first().click({ timeout: 4000 });
      await sleep(600);
      await page.getByText("Mock Model", { exact: true }).last().click({ timeout: 4000 });
      await sleep(700);
    } catch {
      console.log("[e2e] model picker skipped (already selected)");
    }
    await sendPrompt(page, "压测会话创建");
    await page.getByText("STRESS_SEED_READY", { exact: false }).first().waitFor({ timeout: 60_000 });
    await sleep(600);
    await app.close();
    app = null;

    // ---- 2) 往 transcript 追加 300 轮 × 10 条 = 3000 条工具记录 + 50 条 todo ----
    const seeded = seedTranscript(dataDir);
    console.log(
      `[e2e] seeded session=${seeded.sessionId} rows=${seeded.rows} subagents=${SUBAGENTS} bg=${BG_COMMANDS} todos=${TODO_COUNT}`,
    );

    // ---- 3) 重启（内存 run store / 后台台账清空），打开历史会话走纯历史重建 ----
    launched = await launch(dataDir);
    app = launched.app;
    page = launched.page;
    // 会话标题由模型首条回复智能命名（STRESS_SEED_READY → STRESSSEEDREADY）
    const sessionRow = page
      .getByText(/STRESSSEEDREADY|STRESS[_ ]?SEED[_ ]?READY|压测会话创建/i)
      .first();
    await sessionRow.waitFor({ timeout: 60_000 });
    const openT0 = Date.now();
    await sessionRow.click();

    const capsules = page.locator('[data-slot="composer-task-capsules"]');
    // 人工/焦点干扰容错：弹层被点掉时重开；滚动虚拟列表并验证末条可见
    const menuLocator = () =>
      page.locator('[data-slot="popover-content"][data-capsule-menu="1"]');
    const ensureMenu = async () => {
      if ((await menuLocator().count()) === 0) {
        await page.keyboard.press("Escape");
        await sleep(120);
        await capsules.getByRole("button", { name: "已结束" }).first().click();
        await menuLocator().waitFor({ timeout: 10_000 });
      }
      return menuLocator();
    };
    const ensureSub = async (key, groupRe) => {
      const sub = page.locator(`[data-slot="popover-content"][data-capsule-sub="${key}"]`);
      if ((await sub.count()) > 0) return sub;
      const menu = await ensureMenu();
      await menu.getByRole("button", { name: groupRe }).first().click();
      await sub.waitFor({ timeout: 15_000 });
      return sub;
    };
    const scrollSubToBottom = async (key, groupRe, lastTextRe) => {
      let sub = await ensureSub(key, groupRe);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const list = sub.locator('[data-slot="capsule-virtual-list"]');
        try {
          await list.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
          });
          await sub.getByText(lastTextRe).first().waitFor({ timeout: 4_000 });
          return sub;
        } catch (error) {
          if (attempt === 3) throw error;
          // 被外部点击关掉/切走：清掉并重开
          await page.keyboard.press("Escape").catch(() => {});
          await sleep(200);
          await page.keyboard.press("Escape").catch(() => {});
          await sleep(150);
          sub = await ensureSub(key, groupRe);
        }
      }
      return sub;
    };
    const ensureTodoPop = async () => {
      const pop = page
        .locator('[data-slot="popover-content"]')
        .filter({ has: page.locator('[data-slot="capsule-virtual-list"]') })
        .first();
      if ((await pop.count()) === 0) {
        await page.keyboard.press("Escape").catch(() => {});
        await sleep(120);
        await capsules.getByText("正在处理", { exact: true }).first().click();
        await pop.waitFor({ timeout: 10_000 });
      }
      return pop;
    };
    await capsules.getByText("正在处理", { exact: true }).first().waitFor({ timeout: 90_000 });
    await capsules.getByText("25/50", { exact: true }).first().waitFor({ timeout: 30_000 });
    await capsules.getByText("已结束", { exact: true }).first().waitFor({ timeout: 30_000 });
    const openMs = Date.now() - openT0;
    console.log(`[e2e] history session ready in ${openMs}ms (capsules 25/50 + 已结束)`);
    assert(openMs < 30_000, `history rebuild took too long: ${openMs}ms`);
    await shot(page, "stress-capsules");

    // ---- 4) 后台一级菜单：两个分组各 0/1500 ----
    await capsules.getByRole("button", { name: "已结束" }).first().click();
    const menu = page.locator('[data-slot="popover-content"][data-capsule-menu="1"]');
    await menu.waitFor({ timeout: 10_000 });
    const subBtn = menu.getByRole("button", { name: /子智能体/ }).first();
    const cmdBtn = menu.getByRole("button", { name: /后台命令/ }).first();
    await subBtn.waitFor({ timeout: 10_000 });
    await cmdBtn.waitFor({ timeout: 10_000 });
    const subBtnText = await subBtn.innerText();
    const cmdBtnText = await cmdBtn.innerText();
    assert(
      subBtnText.includes("0/1500"),
      `subagent menu count mismatch: ${JSON.stringify(subBtnText)}`,
    );
    assert(
      cmdBtnText.includes("0/1500"),
      `command menu count mismatch: ${JSON.stringify(cmdBtnText)}`,
    );

    // ---- 5) 子智能体二级面板：虚拟列表总 1500，DOM 只挂可见窗口行 ----
    const subT0 = Date.now();
    const subMenuBtn = (await ensureMenu()).getByRole("button", { name: /子智能体/ }).first();
    await subMenuBtn.click();
    let subPop = await ensureSub("subagents", /子智能体/);
    let subList = subPop.locator('[data-slot="capsule-virtual-list"]');
    await subList.waitFor({ timeout: 15_000 });
    await subPop.getByText(/stress-sub-1\b/).first().waitFor({ timeout: 30_000 });
    const subTotal = Number(await subList.getAttribute("data-total"));
    const subRendered = await subList.locator('[data-virtual-row]').count();
    const subOpenMs = Date.now() - subT0;
    console.log(
      `[e2e] subagents list: total=${subTotal} rendered=${subRendered} in ${subOpenMs}ms`,
    );
    assert(subTotal === SUBAGENTS, `expected ${SUBAGENTS} subagent rows, got ${subTotal}`);
    assert(subRendered > 0 && subRendered < 80, `virtualization not effective: ${subRendered} rows`);
    assert(
      await subList.evaluate((el) => el.scrollHeight > el.clientHeight),
      "subagent list should be scrollable",
    );
    await shot(page, "stress-subagents-top");
    subPop = await scrollSubToBottom("subagents", /子智能体/, /stress-sub-1500\b/);
    await shot(page, "stress-subagents-bottom");

    // ---- 6) 后台命令二级面板：虚拟列表总 1500（历史重建 + 去重，不能重复） ----
    const cmdT0 = Date.now();
    const cmdMenuBtn = (await ensureMenu()).getByRole("button", { name: /后台命令/ }).first();
    await cmdMenuBtn.click();
    let cmdPop = await ensureSub("commands", /后台命令/);
    const cmdList = cmdPop.locator('[data-slot="capsule-virtual-list"]');
    await cmdList.waitFor({ timeout: 15_000 });
    await cmdPop.getByText(/echo stress-bg-1\b/).first().waitFor({ timeout: 30_000 });
    const cmdTotal = Number(await cmdList.getAttribute("data-total"));
    const cmdRendered = await cmdList.locator('[data-virtual-row]').count();
    const cmdOpenMs = Date.now() - cmdT0;
    console.log(
      `[e2e] commands list: total=${cmdTotal} rendered=${cmdRendered} in ${cmdOpenMs}ms`,
    );
    assert(cmdTotal === BG_COMMANDS, `expected ${BG_COMMANDS} command rows, got ${cmdTotal}`);
    assert(
      cmdRendered > 0 && cmdRendered < 80,
      `virtualization not effective: ${cmdRendered} rows`,
    );
    await shot(page, "stress-commands-top");
    cmdPop = await scrollSubToBottom("commands", /后台命令/, /echo stress-bg-1500\b/);
    await shot(page, "stress-commands-bottom");
    await page.keyboard.press("Escape");
    await sleep(200);
    await page.keyboard.press("Escape");
    await sleep(300);

    // ---- 7) 进度 popover：虚拟列表总 50 ----
    await capsules.getByText("正在处理", { exact: true }).first().click();
    let todoPop = await ensureTodoPop();
    const todoList = todoPop.locator('[data-slot="capsule-virtual-list"]');
    await todoList.waitFor({ timeout: 10_000 });
    await todoPop.getByText("压测任务项 1", { exact: false }).first().waitFor({ timeout: 15_000 });
    const todoTotal = Number(await todoList.getAttribute("data-total"));
    const todoRendered = await todoList.locator('[data-virtual-row]').count();
    console.log(`[e2e] todo list: total=${todoTotal} rendered=${todoRendered}`);
    assert(todoTotal === TODO_COUNT, `expected ${TODO_COUNT} todo rows, got ${todoTotal}`);
    assert(
      await todoList.evaluate((el) => el.scrollHeight > el.clientHeight),
      "todo list should be scrollable",
    );
    await shot(page, "stress-todos-top");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      let list = todoPop.locator('[data-slot="capsule-virtual-list"]');
      try {
        await list.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        await todoPop.getByText("压测任务项 50", { exact: false }).first().waitFor({ timeout: 4_000 });
        break;
      } catch (error) {
        if (attempt === 3) throw error;
        await page.keyboard.press("Escape").catch(() => {});
        await sleep(150);
        todoPop = await ensureTodoPop();
        list = todoPop.locator('[data-slot="capsule-virtual-list"]');
      }
    }
    await shot(page, "stress-todos-bottom");

    // ---- 8) 渲染层无报错（含 React Maximum update depth 回归） ----
    const errs = launched.consoleErrors.filter(
      (e) => !e.includes("Download the React DevTools"),
    );
    console.log(`[e2e] renderer errors: ${JSON.stringify(errs.slice(0, 8))}`);
    assert(errs.length === 0, `renderer reported ${errs.length} console errors`);

    console.log(`[e2e] timings: open=${openMs}ms subagents=${subOpenMs}ms commands=${cmdOpenMs}ms`);
    ok = true;
  } finally {
    try {
      await app?.close();
    } catch {
      /* 已退出 */
    }
    mock.server.close();
    stopDevServer();
    if (ok) {
      if (!keep) {
        try {
          rmSync(dataDir, { recursive: true, force: true });
        } catch {
          /* 清扫失败非致命 */
        }
      }
      console.log(
        `[e2e] PASS — screenshots: ${shotsDir}${keep ? `; data: ${dataDir}` : ""}`,
      );
    } else {
      console.log(`[e2e] FAIL — kept data: ${dataDir}; shots: ${shotsDir}`);
    }
  }
}

run().catch((error) => {
  console.error("[e2e] failed:", error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});

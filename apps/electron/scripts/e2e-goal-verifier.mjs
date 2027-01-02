#!/usr/bin/env node
/**
 * 目标完成验收（verifier）真机 UI e2e（隔离数据目录 + 本地 mock 模型 + 真实渲染层）。
 *   node apps/electron/scripts/e2e-goal-verifier.mjs
 *
 * 覆盖本轮新增链路：
 *  1. goal_complete → 独立 verifier 第一次返回 notSatisfied（带 reason/nextAction）
 *     → 目标保持 active；第二次 goal_complete → verifier passed → 目标完成
 *  2. 真实 Electron DOM 出现两条验收分隔线（未通过 + 通过），在过程折叠之外常显
 *  3. 目标胶囊/验收记录 popover 展示「验收 2 次」与逐次原因/下一步
 *  4. 转录 JSONL 实际落盘两条 goal_verification 行 + goal_state complete
 *
 * 沙箱隔离：KOVA_DATA_DIR + KOVA_CREDENTIALS_FILE 均指向 mkdtemp 目录。
 * 截图目录打印在结尾；失败保留数据目录与截图。
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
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

/* ------------------------------- mock 模型 ------------------------------- */

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
};
const systemTextOf = (body) =>
  Array.isArray(body.messages)
    ? body.messages
        .filter((m) => m.role === "system")
        .map((m) => textOf(m.content))
        .join("\n")
    : "";
const lastUserTextOf = (body) => {
  const users = Array.isArray(body.messages)
    ? body.messages.filter((message) => message.role === "user")
    : [];
  return textOf(users.at(-1)?.content);
};
const goalIdOf = (body) =>
  /Goal id: ([0-9a-fA-F-]{8,})/u.exec(systemTextOf(body))?.[1];
const toolNamesOf = (body) =>
  Array.isArray(body.tools)
    ? body.tools
        .map((tool) => tool?.function?.name)
        .filter((name) => typeof name === "string")
    : [];

function startMockProvider() {
  const requests = [];
  let verifierCalls = 0;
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
      const systemText = systemTextOf(body);
      const tools = toolNamesOf(body);
      const lastUser = lastUserTextOf(body);
      let reply;
      if (systemText.includes("independent completion verifier")) {
        // 验收器请求：无工具；第一次明确拒绝并给下一步，第二次通过
        verifierCalls += 1;
        reply = {
          kind: "text",
          text: JSON.stringify(
            verifierCalls === 1
              ? {
                  passed: false,
                  reason: "README 缺少 API 章节",
                  nextAction: "补 README 的 API 章节",
                }
              : { passed: true, reason: "全部完成", nextAction: "" },
          ),
        };
      } else if (systemText.includes("生成简短会话标题")) {
        reply = { kind: "text", text: "README 补全" };
      } else if (systemText.includes("You are operating in Goal mode")) {
        // 主模型：收到目标/续跑后调用 goal_complete；被 verifier 拒后同一轮继续补交
        reply = {
          kind: "tool",
          name: "goal_complete",
          args: { goal_id: goalIdOf(body) ?? "", summary: "补好了" },
        };
      } else if (tools.length === 0) {
        reply = { kind: "text", text: "ok" };
      } else {
        reply = { kind: "text", text: "ok" };
      }
      const model = typeof body.model === "string" ? body.model : "mock-model";
      const id = `chatcmpl-${requests.length}`;
      const chunk = (delta, finish, usage) => ({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      if (reply.kind === "tool") {
        res.write(
          `data: ${JSON.stringify(
            chunk(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${requests.length}`,
                    type: "function",
                    function: {
                      name: reply.name,
                      arguments: JSON.stringify(reply.args),
                    },
                  },
                ],
              },
              null,
            ),
          )}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify(
            chunk({}, "tool_calls", {
              prompt_tokens: 100,
              completion_tokens: 10,
              total_tokens: 110,
            }),
          )}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify(
            chunk({ role: "assistant", content: reply.text }, null),
          )}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify(
            chunk({}, "stop", {
              prompt_tokens: 100,
              completion_tokens: 10,
              total_tokens: 110,
            }),
          )}\n\n`,
        );
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
        verifierCalls: () => verifierCalls,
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
      // 桌面启动即整文件重建共享凭据镜像：E2E 必须指到沙箱里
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
    if (m.type() === "error") console.error(`[renderer:error] ${m.text()}`);
  });
  page.on("pageerror", (e) => console.error(`[renderer:pageerror] ${String(e)}`));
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
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

async function run() {
  if (!existsSync(electronPath)) throw new Error(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) throw new Error("bun not found (set BUN_BIN)");
  await ensureDevServer();
  ensureElectronMain();

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-goal-verifier-data-"));
  const shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-goal-verifier-shots-"));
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
    ({ app } = await launch(dataDir));
    const page = await app.firstWindow();
    await injectMockModel(page, mock.baseUrl);
    await sleep(800);

    // 选模型
    await page.getByText("请选择模型", { exact: true }).first().click();
    await sleep(600);
    await page.getByText("Mock Model", { exact: true }).last().click();
    await sleep(700);

    // /goal 切档
    const editor = page.locator('[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.type("/goal");
    await sleep(700);
    await page.keyboard.press("Enter");
    await sleep(1200);

    const goalEmptyCapsule = page.locator('[data-slot="aui-goal-capsule"]').first();
    await goalEmptyCapsule.waitFor({ timeout: 10_000 });
    await goalEmptyCapsule.click();
    const goalDialog = page.locator('[data-slot="dialog-content"]').first();
    await goalDialog.waitFor({ timeout: 6_000 });
    // 不要验收标准（直接执行；本轮验证的是 verifier 路径）
    await goalDialog.getByRole("radio", { name: "不要标准", exact: true }).click();
    await sleep(300);
    await goalDialog.getByRole("button", { name: "完成", exact: true }).click();
    await sleep(400);
    console.log("[e2e] goal mode ready (skip criteria)");

    // 发目标 → 模型调 goal_complete → verifier 先拒后过 → 完成
    await editor.click();
    await page.keyboard.type("把 README 补全");
    await page.keyboard.press("Enter");

    if (process.env.DEBUG_DOM === "1") {
      await sleep(8000);
      const pages = page.context().pages();
      const diag = await page.evaluate(async () => {
        const call = async (payload) => {
          const res = await window.kovaHost.invoke("pi_request", {
            payload,
            timeoutMs: 10000,
          });
          if (!res || res.ok !== true) throw new Error(res?.error ?? "invoke failed");
          return JSON.parse(res.value);
        };
        const sessions = await call({ type: "list_sessions" });
        const sid = sessions.sessions?.[0]?.sessionId;
        const snap = sid
          ? await call({ type: "thread_snapshot", sessionId: sid })
          : null;
        const hist = sid
          ? await call({ type: "get_history", sessionId: sid })
          : null;
        return {
          text: document.body.innerText.slice(-2000),
          slots: Array.from(document.querySelectorAll("[data-slot]"))
            .map((el) => el.getAttribute("data-slot"))
            .filter((s) => s && (s.includes("goal") || s.includes("verif") || s.includes("message"))),
          divCount: document.querySelectorAll('[data-slot="aui-goal-verification"]').length,
          sid,
          snapRoles: snap?.snapshot?.messages?.map((m) => [m.role, m.__seq]),
          snapKeys: snap ? Object.keys(snap) : [],
          histRoles: hist?.messages?.map((m) => [m.id, m.parts?.map((p) => p.type)]),
        };
      });
      console.log("[debug-dom]", JSON.stringify(diag, null, 2));
      await shot(page, "debug-after-send");
    }

    // 等两条验收分隔线出现在真实 DOM
    const notSatisfied = page
      .locator('[data-slot="aui-goal-verification"][data-status="notSatisfied"]')
      .first();
    await notSatisfied.waitFor({ timeout: 30_000 });
    await shot(page, "verification-not-satisfied");
    const passed = page
      .locator('[data-slot="aui-goal-verification"][data-status="passed"]')
      .first();
    await passed.waitFor({ timeout: 30_000 });
    await sleep(1200);
    await shot(page, "verification-passed");

    const dividerTexts = await page
      .locator('[data-slot="aui-goal-verification"]')
      .allInnerTexts();
    assert(dividerTexts.length === 2, `expected 2 verification dividers, got ${dividerTexts.length}`);
    assert(
      dividerTexts[0].includes("验收未通过") && dividerTexts[0].includes("README 缺少 API 章节"),
      `notSatisfied divider text wrong: ${dividerTexts[0]}`,
    );
    assert(
      dividerTexts[0].includes("下一步：补 README 的 API 章节"),
      `notSatisfied nextAction missing: ${dividerTexts[0]}`,
    );
    assert(
      dividerTexts[1].includes("验收通过") && !dividerTexts[1].includes("下一步"),
      `passed divider text wrong: ${dividerTexts[1]}`,
    );
    console.log("[e2e] two verification dividers rendered in DOM");

    // 目标完成态胶囊
    const goalCapsule = page.locator('[data-slot="aui-goal-capsule"]').first();
    await goalCapsule.waitFor({ timeout: 15_000 });
    let complete = false;
    for (let i = 0; i < 40; i += 1) {
      const text = await goalCapsule.innerText().catch(() => "");
      if (text.includes("已完成")) {
        complete = true;
        break;
      }
      await sleep(500);
    }
    assert(complete, "goal capsule did not reach 已完成");
    await shot(page, "goal-complete");

    // 打开目标胶囊 popover：验收 2 次入口 + 验收记录内容
    await goalCapsule.click();
    const goalPop = page.locator('[data-slot="popover-content"]').first();
    await goalPop.waitFor({ timeout: 6_000 });
    const verificationTrigger = goalPop.getByText("验收 2 次", { exact: true }).first();
    await verificationTrigger.waitFor({ timeout: 6_000 });
    await verificationTrigger.click();
    await sleep(700);
    const popText = await page.locator('[data-slot="popover-content"]').last().innerText();
    assert(
      popText.includes("完成验收记录（2）") &&
        popText.includes("README 缺少 API 章节") &&
        popText.includes("下一步：补 README 的 API 章节"),
      `verification popover text wrong: ${popText.slice(0, 400)}`,
    );
    await shot(page, "verification-popover");
    console.log("[e2e] verification popover shows both attempts");

    // 转录落盘事实：两条 goal_verification 行 + goal_state complete
    const jsonlFiles = walkFiles(join(dataDir, "sessions")).filter((f) =>
      f.endsWith(".jsonl"),
    );
    const allRows = jsonlFiles.flatMap((f) =>
      readFileSync(f, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean),
    );
    const verificationRows = allRows.filter((r) => r.type === "goal_verification");
    assert(verificationRows.length === 2, `expected 2 goal_verification rows, got ${verificationRows.length}`);
    assert(
      verificationRows[0].status === "notSatisfied" &&
        verificationRows[0].passed === false &&
        verificationRows[0].reason === "README 缺少 API 章节" &&
        verificationRows[0].nextAction === "补 README 的 API 章节",
      `verification row 1 wrong: ${JSON.stringify(verificationRows[0])}`,
    );
    assert(
      verificationRows[1].status === "passed" && verificationRows[1].passed === true,
      `verification row 2 wrong: ${JSON.stringify(verificationRows[1])}`,
    );
    const goalStateRows = allRows.filter((r) => r.type === "goal_state" && r.goal);
    const lastGoal = goalStateRows.at(-1)?.goal;
    assert(lastGoal?.status === "complete", `last goal_state not complete: ${JSON.stringify(lastGoal?.status)}`);
    assert(Array.isArray(lastGoal.verifications) && lastGoal.verifications.length === 2, "goal_state missing verifications");
    assert(mock.verifierCalls() === 2, `expected 2 verifier calls, got ${mock.verifierCalls()}`);
    console.log("[e2e] transcript rows + goal_state verified");
    ok = true;
  } finally {
    try {
      await app?.close();
    } catch {
      /* 已退出 */
    }
    mock.server.close();
    stopDevServer();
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

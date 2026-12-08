#!/usr/bin/env node
/**
 * MCP Apps 端到端（隔离数据目录 + 本地 mock 模型 + 真实 sidecar/渲染层）：
 *   node apps/electron/scripts/e2e-mcp-app.mjs
 *
 * 不消耗模型额度：本地 OpenAI 兼容 SSE 端点脚本化返回一次 mcp 网关调用，
 * 指向仓库自带的 fake-mcp-server（MCP_FAKE_APP=1 暴露 ui://fake/app.html）。
 *
 * 覆盖两段：
 *  1. 管理面直连：渲染层 invoke pi_request(read_mcp_app_resource) → sidecar
 *     懒连接 fake server → resources/read 原始 HTML 回来；
 *  2. UI 闭环：工具行出现「打开 MCP App」→ 点击 → 右侧面板新增 MCP App
 *     标签并渲染出「Fake MCP App」，且不长期停在「正在加载界面…」。
 *
 * 截图目录打印在结尾；失败保留数据目录与截图（KEEP=1 成功也保留）。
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
const fakeServer = join(repo, "packages", "pi-harness", "test", "fake-mcp-server.mjs");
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

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
};
const lastUserTextOf = (body) => {
  const users = Array.isArray(body.messages)
    ? body.messages.filter((message) => message.role === "user")
    : [];
  return textOf(users.at(-1)?.content);
};
const toolNamesOf = (body) =>
  Array.isArray(body.tools)
    ? body.tools.map((tool) => tool?.function?.name).filter((name) => typeof name === "string")
    : [];

function startMockProvider() {
  const requests = [];
  let appCallIssued = false;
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
      const tools = toolNamesOf(body);
      const lastUser = lastUserTextOf(body);
      let reply;
      if (tools.length === 0) {
        reply = { kind: "text", text: "MCP App 卡片测试" };
      } else if (tools.includes("mcp") && !appCallIssued) {
        appCallIssued = true;
        reply = {
          kind: "tool",
          name: "mcp",
          args: {
            action: "call",
            tool: "fake__app_echo",
            args: JSON.stringify({ text: lastUser || "e2e" }),
          },
        };
      } else {
        reply = { kind: "text", text: "卡片已打开。" };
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
      const isTitle = tools.length === 0;
      const finishText = () => {
        res.write(`data: ${JSON.stringify(chunk({ role: "assistant", content: reply.text }, null))}\n\n`);
        res.write(
          `data: ${JSON.stringify(
            chunk({}, "stop", {
              prompt_tokens: 100,
              completion_tokens: 10,
              total_tokens: 110,
            }),
          )}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      };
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
                    function: { name: reply.name, arguments: JSON.stringify(reply.args) },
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
        res.write("data: [DONE]\n\n");
        res.end();
      } else if (!isTitle && appCallIssued) {
        // 工具执行很快；把收尾轮压住 30s，让 UI 保持 running/工具行可见，
        // e2e 有时间点击「打开 MCP App」，也模拟真实慢工具回合。
        setTimeout(finishText, 30_000);
      } else {
        finishText();
      }
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
      });
    });
  });
}

/* -------------------------------- 启动应用 -------------------------------- */

async function launch(dataDir, env) {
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
      ...env,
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
      models: [{ id: "mock-model", name: "Mock Model", contextWindow: 200_000, maxTokens: 8_192 }],
    });
    const model = await call({ type: "set_model", provider: added.provider, modelId: "mock-model" });
    return { added, model };
  }, { baseUrl });
  assert(injected?.added?.provider, "mock provider injection failed");
  return injected;
}

/** 渲染层 → IPC → sidecar → fake MCP server 直连读一次 ui:// 文档 */
async function probeDirectRead(page) {
  return page.evaluate(async () => {
    const t0 = performance.now();
    try {
      const res = await window.kovaHost.invoke("pi_request", {
        payload: {
          type: "read_mcp_app_resource",
          name: "fake",
          uri: "ui://fake/app.html",
        },
        timeoutMs: 45_000,
      });
      const ms = Math.round(performance.now() - t0);
      if (!res || res.ok !== true) {
        return { ok: false, ms, error: res?.error ?? "invoke returned !ok" };
      }
      const line = JSON.parse(res.value);
      return {
        ok: line.type === "mcp_app_resource",
        ms,
        type: line.type,
        mimeType: line.mimeType,
        hasContent: typeof line.content === "string" && line.content.includes("Fake MCP App"),
        meta: line.meta ?? null,
        error: line.errorText ?? null,
      };
    } catch (err) {
      return { ok: false, ms: Math.round(performance.now() - t0), error: String(err) };
    }
  });
}

function checkPrereqs() {
  if (!existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) fail("bun not found as an absolute path (set BUN_BIN)");
  if (!existsSync(fakeServer)) fail(`fake MCP server missing: ${fakeServer}`);
}

async function run() {
  checkPrereqs();
  await ensureDevServer();
  ensureElectronMain();

  const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-mcp-app-data-"));
  const workDir = mkdtempSync(join(tmpdir(), "kova-e2e-mcp-app-work-"));
  const shotsDir = mkdtempSync(join(tmpdir(), "kova-e2e-mcp-app-shots-"));
  let shotIndex = 0;
  const shot = async (page, name) => {
    shotIndex += 1;
    await page.screenshot({
      path: join(shotsDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`),
    });
  };

  // 隔离的 MCP 面：系统层只放 fake server；缓存/审计/插件都进临时目录
  const mcpConfig = join(workDir, "mcp.json");
  writeFileSync(
    mcpConfig,
    JSON.stringify({
      mcpServers: {
        fake: {
          type: "stdio",
          command: bunBin,
          args: [fakeServer],
          env: { MCP_FAKE_APP: "1" },
          description: "e2e fake MCP App server",
          approveTools: ["*"],
          lifecycle: "eager",
        },
      },
    }),
    "utf8",
  );
  const mcpEnv = {
    PI_MCP_CONFIG: mcpConfig,
    PI_MCP_CACHE_PATH: join(workDir, "mcp-cache.json"),
    PI_MCP_AUDIT_PATH: join(workDir, "mcp-audit.jsonl"),
    PI_PLUGINS_DIR: join(workDir, "plugins"),
  };
  mkdirSync(mcpEnv.PI_PLUGINS_DIR, { recursive: true });

  const mock = await startMockProvider();
  console.log(`[e2e] data: ${dataDir}`);
  console.log(`[e2e] shots: ${shotsDir}`);
  console.log(`[e2e] mock: ${mock.baseUrl}`);

  let app = null;
  let ok = false;
  try {
    const launched = await launch(dataDir, mcpEnv);
    app = launched.app;
    const page = launched.page;

    await injectMockModel(page, mock.baseUrl);
    await sleep(800);

    // 选模型（首启没有已选项；已记住时跳过）
    try {
      await page.getByText("请选择模型", { exact: true }).first().click({ timeout: 4000 });
      await sleep(600);
      await page.getByText("Mock Model", { exact: true }).last().click({ timeout: 4000 });
      await sleep(700);
    } catch {
      console.log("[e2e] model picker skipped (already selected)");
    }

    // 1) 管理面直连：必须拿到 HTML，才谈得上 iframe
    const direct = await probeDirectRead(page);
    console.log("[e2e] direct read:", JSON.stringify(direct));
    assert(direct.ok, `read_mcp_app_resource failed: ${direct.error ?? "bad response"}`);
    assert(direct.hasContent, "read_mcp_app_resource returned no expected HTML");
    // CSP/权限只在 resources/list 的资源定义上：宿主必须从清单回退合并
    assert(direct.meta?.csp, "read_mcp_app_resource lost _meta.ui from resource list");
    await shot(page, "direct-read-ok");

    // 2) UI 闭环：发一句 → mock 返回 mcp 网关调用 → 工具行 → 打开 App
    await page.evaluate(() => {
      const cm = document.querySelector(".cm-content");
      if (cm instanceof HTMLElement) cm.focus();
    });
    await page.waitForTimeout(300);
    const editor = page.locator(".cm-content").first();
    if ((await editor.count()) > 0) {
      await editor.click();
    } else {
      await page.locator('[contenteditable="true"]').first().click();
    }
    await page.keyboard.type("请打开测试卡片", { delay: 12 });
    await page.waitForTimeout(300);
    await page.keyboard.press("Enter");

    const openBtn = page.getByRole("button", { name: "打开 MCP App", exact: true }).first();
    const deadline = Date.now() + 90_000;
    try {
      while (Date.now() < deadline) {
        if (await openBtn.isVisible().catch(() => false)) break;
        // 回合结束后工具行会被收进「本轮过程」：出现就点开，再继续等
        const summary = page.getByText("本轮过程", { exact: true }).first();
        if (await summary.isVisible().catch(() => false)) {
          await summary.click().catch(() => undefined);
        }
        await page.waitForTimeout(500);
      }
      await openBtn.waitFor({ timeout: 1000 });
    } catch (err) {
      await shot(page, "tool-row-timeout");
      const text = await page.evaluate(() => document.body.innerText);
      console.error("[e2e] body after timeout:\n" + text.slice(0, 2400));
      console.error("[e2e] renderer errors:", JSON.stringify(launched.consoleErrors.slice(0, 10)));
      throw err;
    }
    await shot(page, "tool-row");
    const clickAt = Date.now();
    await openBtn.click();

    // 期望进右侧面板标签，而不是居中 Dialog
    await page.getByText("MCP App · fake", { exact: true }).first().waitFor({ timeout: 15_000 });
    assert(
      (await page.locator('[data-slot="dialog-content"]').count()) === 0,
      "MCP App opened as a Dialog instead of the right panel",
    );
    await shot(page, "panel-opening");

    // 等 iframe 真正把 srcdoc 渲染出来；若一直 loading 会在这里超时
    const iframe = page.locator('iframe[title="MCP App · fake"]').first();
    await iframe.waitFor({ timeout: 20_000 });
    const frame = page.frameLocator('iframe[title="MCP App · fake"]');
    await frame.locator("h1").waitFor({ timeout: 20_000 });
    const heading = (await frame.locator("h1").innerText()).trim();
    const loadMs = Date.now() - clickAt;
    assert(heading.includes("Fake MCP App"), `unexpected iframe content: ${heading}`);

    // 不得残留 loading 文案
    const loadingVisible = await page
      .getByText("正在加载界面…", { exact: true })
      .count();
    assert(loadingVisible === 0, "panel still shows loading text after iframe rendered");

    // 桥握手：app 发 ui/initialize → host 回 → app 发 initialized → host 推 tool-result
    await frame.locator("#ready").getByText("ready", { exact: true }).waitFor({
      timeout: 10_000,
    });
    // 官方 ui/message 形状（content 数组）应被解析并写回主输入框
    await page.waitForFunction(
      () => (document.querySelector(".cm-content")?.textContent ?? "").includes("from-app"),
      undefined,
      { timeout: 5000 },
    );

    // 1) 切标签不丢状态：输入内容 → 开「活动」→ 切回 MCP App
    await frame.locator("#note").fill("draft");
    await page.getByRole("button", { name: "新标签", exact: true }).first().click();
    await page.getByRole("menuitem", { name: "活动", exact: true }).first().click();
    await page.waitForTimeout(500);
    await page.getByText("MCP App · fake", { exact: true }).first().click();
    await page.waitForTimeout(400);
    const kept = await frame
      .locator("#note")
      .evaluate((el) => /** @type {HTMLInputElement} */ (el).value);
    assert(kept === "draft", `MCP App state lost after tab switch (got ${kept})`);
    await shot(page, "panel-state-kept");

    // 2) 拖宽面板 → host 推 host-context-changed，app 侧拿到新尺寸
    const handle = page.locator("[data-panel]").last();
    const box = await handle.boundingBox();
    if (box) {
      const y = box.y + box.height / 2;
      await page.mouse.move(box.x + 1, y);
      await page.mouse.down();
      await page.mouse.move(box.x - 140, y, { steps: 10 });
      await page.mouse.up();
    }
    await page.waitForTimeout(800);
    const ctx = (await frame.locator("#ctx").innerText()).trim();
    assert(
      /\d+x\d+/.test(ctx),
      `no host-context-changed after panel resize (ctx=${JSON.stringify(ctx)})`,
    );

    await shot(page, "panel-rendered");
    console.log(`[e2e] panel iframe rendered in ${loadMs}ms: ${heading}`);
    console.log(`[e2e] resize context: ${ctx}`);
    console.log(`[e2e] mock requests: ${mock.requests.length}`);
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
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        /* 清扫失败非致命 */
      }
      console.log(`[e2e] PASS — screenshots: ${shotsDir}`);
    } else {
      console.log(`[e2e] FAIL — kept data: ${dataDir}; work: ${workDir}; shots: ${shotsDir}`);
    }
  }
}

run().catch((error) => {
  console.error("[e2e] failed:", error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});

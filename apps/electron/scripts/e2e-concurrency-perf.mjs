#!/usr/bin/env node
/**
 * 4 会话并发性能压测（隔离数据目录 + 真实 Electron + 真实渲染层 + 真实 sidecar）：
 *   node apps/electron/scripts/e2e-concurrency-perf.mjs
 *   或 bun run --filter kova-electron-main e2e:concurrency-perf
 *
 * 场景：预置 4 个各带 300 轮历史（含 2KB 工具结果，单会话转录 MB 级）的会话，
 * 用一个本地 OpenAI 兼容 SSE mock 依次在 4 个会话里发 prompt；mock 每条流
 * 持续 ~20s，保证 4 条流真实重叠。期间采样：
 *  - sidecar 日志里的 `[snapshot]` 行数与耗时/体积（每轮到底拉了几次全量快照）；
 *  - renderer longtask / 事件循环漂移 / JS 堆；
 *  - resource_sample 的 Kova 进程组、AI 运行时组 CPU 与内存；
 *  - 主进程 app.log 的 slow-op。
 *
 * 这是诊断型用例：输出数值供改前/改后对照，阈值只挡挂死。
 * 沙箱纪律：必须同时设 KOVA_DATA_DIR + KOVA_CREDENTIALS_FILE。
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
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
const SESSION_COUNT = 4;
const PROMPT_STREAM_MS = 20_000;
// TOOLS=1：每会话先走 write → read → bash 三轮真实宿主工具，再流式收尾，
// 压测工具宿主并发/主进程 slow-op/工具往返延迟（TOOLS_STREAM_MS 可缩短尾流）
const TOOLS_MODE = process.env.TOOLS === "1";
const TOOL_STREAM_MS = Math.max(1000, Number(process.env.TOOLS_STREAM_MS ?? 5000) || 5000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, message) => {
  if (!cond) throw new Error(message);
};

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
const appVersion = JSON.parse(
  readFileSync(join(electronDir, "package.json"), "utf8"),
).version;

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
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const users = messages.filter((message) => message.role === "user");
  return textOf(users.at(-1)?.content);
};

/** 每条响应按 ~20s 流完；4 个会话的发送间隔足够让流真实重叠。 */
function startMockProvider() {
  const requests = [];
  let completed = 0;
  let activeRequests = 0;
  let maxActiveRequests = 0;
  /** TOOLS_MODE：每会话工具往返状态 */
  const toolSessions = new Map();
  const toolLatencies = [];
  const server = createServer((req, res) => {
    if (req.method === "GET" && /\/v1\/models/.test(req.url ?? "")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "mock-model", object: "model", owned_by: "mock" }],
        }),
      );
      return;
    }
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        body = {};
      }
      const n = requests.length + 1;
      const prompt = lastUserTextOf(body);
      const toolSessionMatch = /并发测试\s*(\d+)/.exec(prompt);
      const sessionKey = toolSessionMatch ? Number(toolSessionMatch[1]) : null;
      requests.push({
        n,
        at: Date.now(),
        prompt,
        bodyBytes: raw.length,
        streamMs: 0,
        bytes: 0,
        session: sessionKey,
        tool: null,
      });
      activeRequests += 1;
      maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
      let releasedActive = false;
      const releaseActive = () => {
        if (releasedActive) return;
        releasedActive = true;
        activeRequests = Math.max(0, activeRequests - 1);
      };
      res.on("close", releaseActive);
      const model = typeof body.model === "string" ? body.model : "mock-model";
      const id = `chatcmpl-conc-${n}`;
      const chunk = (delta, finish, usage) => ({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      });
      const sseHeaders = () => {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
      };

      // TOOLS_MODE：按当前用户消息之后的 tool_calls 顺序决定 write → read → bash → 收尾
      if (TOOLS_MODE && sessionKey !== null) {
        const messages = Array.isArray(body.messages) ? body.messages : [];
        let lastUserIdx = -1;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.role === "user") {
            lastUserIdx = i;
            break;
          }
        }
        const recentCalls = messages
          .slice(lastUserIdx + 1)
          .filter((m) => m?.role === "assistant" && Array.isArray(m.tool_calls))
          .flatMap((m) => m.tool_calls)
          .map((c) => c?.function?.name);
        const state = toolSessions.get(sessionKey) ?? {
          lastTool: null,
          lastEndAt: null,
          round: 0,
        };
        toolSessions.set(sessionKey, state);
        if (state.lastEndAt !== null && state.lastTool) {
          toolLatencies.push({
            session: sessionKey,
            tool: state.lastTool,
            ms: Date.now() - state.lastEndAt,
          });
        }
        let toolName = null;
        let toolArgs = null;
        if (!recentCalls.includes("write")) {
          toolName = "write";
          toolArgs = {
            file_path: `e2e-tool-${sessionKey}.txt`,
            content: `tool-${sessionKey}-${state.round}\n`,
          };
        } else if (!recentCalls.includes("read")) {
          toolName = "read";
          toolArgs = { file_path: `e2e-tool-${sessionKey}.txt` };
        } else if (!recentCalls.includes("bash")) {
          toolName = "bash";
          toolArgs = {
            command: `cat e2e-tool-${sessionKey}.txt && echo TOOL_DONE_${sessionKey}`,
          };
        }
        if (toolName) {
          state.round += 1;
          state.lastTool = toolName;
          const callId = `call_${sessionKey}_${state.round}_${Date.now()}`;
          requests[n - 1].tool = toolName;
          requests[n - 1].bytes = 0;
          sseHeaders();
          const first = `data: ${JSON.stringify(
            chunk(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: callId,
                    type: "function",
                    function: {
                      name: toolName,
                      arguments: JSON.stringify(toolArgs),
                    },
                  },
                ],
              },
              null,
            ),
          )}\n\n`;
          const last = `data: ${JSON.stringify(
            chunk({}, "tool_calls", {
              prompt_tokens: 1000,
              completion_tokens: 20,
              total_tokens: 1020,
            }),
          )}\n\n`;
          requests[n - 1].bytes = first.length + last.length;
          requests[n - 1].streamMs = Date.now() - requests[n - 1].at;
          res.write(first);
          res.write(last);
          res.write("data: [DONE]\n\n");
          res.end(() => {
            releaseActive();
            state.lastEndAt = Date.now();
          });
          return;
        }
        state.lastEndAt = null;
        state.lastTool = null;
      }

      sseHeaders();
      // 每块内容都带唯一序号，避开 harness 的重复循环检测（否则会被中止重试，
      // 快照计数混入重试噪声）
      // TOOLS_MODE 尾流按 TOOL_STREAM_MS 缩放正文长度（parts 约 2.5×条目数，
      // interval 下限 10ms → 条目数 ≈ 目标秒数 * 1000 / 25）
      const repeatCount = TOOLS_MODE
        ? Math.max(20, Math.round(TOOL_STREAM_MS / 25))
        : 900;
      const text =
        `并发回复 ${n}：` +
        Array.from(
          { length: repeatCount },
          (_, i) => `片段${i}-${(i * 7919) % 1009}号继续分析文件${(i * 103729) % 9973}。`,
        ).join("");
      const parts = text.match(/.{1,12}/gs) ?? [text];
      // 每 40ms 一块，parts 数决定总时长；TOOLS_MODE 尾流用 TOOL_STREAM_MS
      const targetStreamMs = TOOLS_MODE ? TOOL_STREAM_MS : PROMPT_STREAM_MS;
      const intervalMs = Math.max(
        10,
        Math.floor(targetStreamMs / Math.max(1, parts.length)),
      );
      let index = 0;
      let ended = false;
      const startedAt = Date.now();
      const timer = setInterval(() => {
        if (ended) return;
        if (index >= parts.length) {
          ended = true;
          clearInterval(timer);
          const usage = {
            prompt_tokens: 1000,
            completion_tokens: parts.length,
            total_tokens: 1000 + parts.length,
          };
          const final = `data: ${JSON.stringify(chunk({}, "stop", usage))}\n\n`;
          requests[n - 1].streamMs = Date.now() - startedAt;
          res.write(final);
          res.write("data: [DONE]\n\n");
          res.end(() => releaseActive());
          completed += 1;
          return;
        }
        const payload = `data: ${JSON.stringify(
          chunk({ content: parts[index++] }, null),
        )}\n\n`;
        requests[n - 1].bytes += payload.length;
        res.write(payload);
      }, intervalMs);
      res.on("close", () => {
        releaseActive();
        if (!ended) {
          ended = true;
          clearInterval(timer);
        }
      });
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
        toolLatencies,
        get maxActive() {
          return maxActiveRequests;
        },
        get completed() {
          return completed;
        },
      });
    });
  });
}

/* -------------------------------- dev 服务 -------------------------------- */

const reachableAt = async (url) => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return false;
    return (await res.text()).includes("data-boot-splash");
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
  console.log(`[e2e] starting next dev on ${devUrl} ...`);
  const port = new URL(devUrl).port || "3000";
  nextProc = spawn(
    join(repo, "apps/desktop/node_modules/.bin/next"),
    ["dev", "-p", port],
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
  throw new Error(`next dev not reachable at ${devUrl} within 150s`);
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
    /* already gone */
  }
  nextProc = null;
}

function ensureElectronMain() {
  const out = join(electronDir, "dist", "main.cjs");
  if (existsSync(out)) return;
  console.log("[e2e] building electron main ...");
  execFileSync(process.execPath, ["scripts/build.mjs"], {
    cwd: electronDir,
    stdio: "inherit",
  });
}

function checkPrereqs() {
  if (!existsSync(electronPath)) throw new Error(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) throw new Error("bun not found (set BUN_BIN)");
}

/* ---------------------------------- git ---------------------------------- */

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

function makeRepo(base) {
  const dir = join(base, "repo");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  for (let i = 0; i < 40; i += 1) {
    writeFileSync(
      join(dir, `mod-${String(i).padStart(2, "0")}.ts`),
      Array.from({ length: 40 }, (_, n) => `export const v${i}_${n} = ${n};`).join("\n") + "\n",
    );
  }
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

/* -------------------------------- 应用启动 -------------------------------- */

async function launchApp(dataDir) {
  const app = await _electron.launch({
    executablePath: electronPath,
    args: [".", "--dev"],
    cwd: electronDir,
    env: {
      ...process.env,
      KOVA_DATA_DIR: dataDir,
      // 桌面启动即整文件重建用户级 credentials.json：E2E 必须指到沙箱
      KOVA_CREDENTIALS_FILE: join(dataDir, "shared-credentials.json"),
      KOVA_RUN_LEASE_DIR: join(dataDir, "run-leases"),
      KOVA_WORKER_BIN: bunBin,
      KOVA_WORKER_ARGS: JSON.stringify(["src/index.ts"]),
      KOVA_WORKER_CWD: sidecarDir,
      KOVA_DEV_URL: devUrl,
      // 打开 sidecar 的 [snapshot] 每次快照日志（窗口/体积/耗时）
      KOVA_LOG_LEVEL: "debug",
      PI_LOG_LEVEL: "event",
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
  await sleep(2200);
  const whatsNew = page.getByRole("button", { name: "知道了", exact: true });
  if (await whatsNew.isVisible().catch(() => false)) {
    await whatsNew.click().catch(() => {});
    await sleep(300);
  }
  return { app, page, consoleErrors };
}

/* --------------------------------- 日志 --------------------------------- */

function findLatestLog(dataDir, name) {
  const root = join(dataDir, "logs");
  if (!existsSync(root)) return null;
  let best = null;
  for (const day of readdirSync(root)) {
    const file = join(root, day, name);
    if (!existsSync(file)) continue;
    const st = statSync(file);
    if (!best || st.mtimeMs > best.mtimeMs) best = { file, mtimeMs: st.mtimeMs };
  }
  return best?.file ?? null;
}

function parseSnapshotLog(text) {
  const entries = [];
  for (const line of text.split("\n")) {
    // 新格式：... window=N rows=M bytes=fileSize payload=responseBytes hasMore=... mode=full|delta
    const match =
      /\[snapshot\] (\S+) (\d+)ms messages=(\d+) window=(\d+) rows=(\d+) bytes=(\d+) payload=(\d+) hasMore=(\w+) mode=(\w+)/.exec(
        line,
      );
    if (match) {
      entries.push({
        sessionId: match[1],
        ms: Number(match[2]),
        messages: Number(match[3]),
        window: Number(match[4]),
        rows: Number(match[5]),
        bytes: Number(match[6]),
        payload: Number(match[7]),
        hasMore: match[8] === "true",
        mode: match[9],
      });
      continue;
    }
    // 旧格式（改前构建）：payload 未知，按文件体积近似，mode 记为 full
    const legacy =
      /\[snapshot\] (\S+) (\d+)ms messages=(\d+) window=(\d+) bytes=(\d+) hasMore=(\w+)/.exec(
        line,
      );
    if (!legacy) continue;
    entries.push({
      sessionId: legacy[1],
      ms: Number(legacy[2]),
      messages: Number(legacy[3]),
      window: Number(legacy[4]),
      rows: Number(legacy[4]),
      bytes: Number(legacy[5]),
      payload: Number(legacy[5]),
      hasMore: legacy[6] === "true",
      mode: "full",
    });
  }
  return entries;
}

function summarizeSnapshots(entries) {
  const bySession = {};
  for (const e of entries) {
    const s = (bySession[e.sessionId] ??= {
      count: 0,
      full: 0,
      delta: 0,
      totalMs: 0,
      maxMs: 0,
      totalBytes: 0,
      maxBytes: 0,
      totalPayload: 0,
      maxPayload: 0,
      messages: 0,
    });
    s.count += 1;
    if (e.mode === "delta") s.delta += 1;
    else s.full += 1;
    s.totalMs += e.ms;
    s.maxMs = Math.max(s.maxMs, e.ms);
    s.totalBytes += e.bytes;
    s.maxBytes = Math.max(s.maxBytes, e.bytes);
    s.totalPayload += e.payload;
    s.maxPayload = Math.max(s.maxPayload, e.payload);
    s.messages = Math.max(s.messages, e.messages);
  }
  return {
    total: entries.length,
    full: entries.filter((e) => e.mode !== "delta").length,
    delta: entries.filter((e) => e.mode === "delta").length,
    totalMs: entries.reduce((sum, e) => sum + e.ms, 0),
    maxMs: entries.reduce((max, e) => Math.max(max, e.ms), 0),
    totalBytes: entries.reduce((sum, e) => sum + e.bytes, 0),
    maxBytes: entries.reduce((max, e) => Math.max(max, e.bytes), 0),
    totalPayload: entries.reduce((sum, e) => sum + e.payload, 0),
    maxPayload: entries.reduce((max, e) => Math.max(max, e.payload), 0),
    maxDeltaPayload: entries
      .filter((e) => e.mode === "delta")
      .reduce((max, e) => Math.max(max, e.payload), 0),
    bySession,
    entries,
  };
}

function parseSnapshotSends(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    const match = /\[snapshot-send\] (\S+) (\d+)ms total vs (\d+)ms build/.exec(line);
    if (!match) continue;
    const totalMs = Number(match[2]);
    const buildMs = Number(match[3]);
    rows.push({ sessionId: match[1], totalMs, buildMs, sendMs: Math.max(0, totalMs - buildMs) });
  }
  return rows;
}

function summarizeSends(rows) {
  return {
    count: rows.length,
    totalSendMs: rows.reduce((sum, r) => sum + r.sendMs, 0),
    maxSendMs: rows.reduce((max, r) => Math.max(max, r.sendMs), 0),
    totalBuildMs: rows.reduce((sum, r) => sum + r.buildMs, 0),
    rows,
  };
}

function parseSlowOps(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    const match = /\[slow-op\] (.+?) (\d+)ms/.exec(line);
    if (match) rows.push({ label: match[1], ms: Number(match[2]) });
  }
  return rows;
}


function summarizeCpuProfile(profile) {
  const nodes = new Map((profile.nodes ?? []).map((n) => [n.id, n]));
  const byFn = new Map();
  const byUrl = new Map();
  const byStack = new Map();
  const parentOf = new Map();
  for (const n of profile.nodes ?? []) {
    for (const child of n.children ?? []) parentOf.set(child, n.id);
  }
  let totalUs = 0;
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const labelOf = (node) => {
    if (!node?.callFrame) return "?";
    const cf = node.callFrame;
    const url = (cf.url ?? "").split("/").pop() ?? "";
    return `${cf.functionName || "(anonymous)"}@${url}:${(cf.lineNumber ?? 0) + 1}`;
  };
  for (let i = 0; i < samples.length; i += 1) {
    const node = nodes.get(samples[i]);
    if (!node?.callFrame) continue;
    const dt = Math.max(0, deltas[i] ?? 0);
    totalUs += dt;
    const cf = node.callFrame;
    const url = (cf.url ?? "").split("/").pop() ?? "";
    const fn = cf.functionName || "(anonymous)";
    const key = `${fn} @ ${url}:${(cf.lineNumber ?? 0) + 1}`;
    byFn.set(key, (byFn.get(key) ?? 0) + dt);
    byUrl.set(url, (byUrl.get(url) ?? 0) + dt);
    // 自底向上取 4 层调用栈，定位「谁触发了高频 jsxDEV / onContentResize」
    const stack = [labelOf(node)];
    let pid = parentOf.get(node.id);
    for (let d = 0; d < 3 && pid !== undefined; d += 1) {
      const pn = nodes.get(pid);
      stack.push(labelOf(pn));
      pid = parentOf.get(pid);
    }
    const sk = stack.join(" <- ");
    byStack.set(sk, (byStack.get(sk) ?? 0) + dt);
  }
  const toMs = (us) => Math.round(us / 100) / 10;
  return {
    totalMs: toMs(totalUs),
    topFunctions: [...byFn.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([fn, us]) => ({ fn, ms: toMs(us), pct: Math.round((us / Math.max(1, totalUs)) * 1000) / 10 })),
    topStacks: [...byStack.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([stack, us]) => ({ stack, ms: toMs(us), pct: Math.round((us / Math.max(1, totalUs)) * 1000) / 10 })),
    topUrls: [...byUrl.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([url, us]) => ({ url, ms: toMs(us), pct: Math.round((us / Math.max(1, totalUs)) * 1000) / 10 })),
  };
}

/* --------------------------------- 主流程 --------------------------------- */

/** renderer 探针：长任务、事件循环漂移、堆（从调用时刻开始记） */
async function installRendererProbes(page) {
  await page.evaluate(() => {
    window.__conc = {
      long: [],
      lag: [],
      heap: [],
      loaf: [],
      longAttr: [],
      probeStart: performance.now(),
      sends: [],
    };
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__conc.long.push(Math.round(entry.duration));
          // LongTask attribution（Chromium）：只知道是 window/自执行或跨域 iframe，
          // 但至少能把「哪类容器/帧」与时间点对上。
          const attrs = Array.isArray(entry.attribution)
            ? entry.attribution.map((a) => ({
                name: a.name,
                containerType: a.containerType,
                containerSrc: a.containerSrc,
                containerId: a.containerId,
                containerName: a.containerName,
              }))
            : [];
          window.__conc.longAttr.push({
            duration: Math.round(entry.duration),
            startTime: Math.round(entry.startTime),
            attrs,
          });
        }
      });
      observer.observe({ entryTypes: ["longtask"] });
      window.__concObserver = observer;
    } catch {
      /* 环境不支持 longtask */
    }
    try {
      // LoAF（long-animation-frame）：给出每帧里具体执行的脚本、渲染/样式耗时，
      // 用于把 100ms+ 掉帧归因到具体函数/模块（dev 构建 sourceURL 含文件路径）。
      const loafObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__conc.loaf.push({
            duration: Math.round(entry.duration),
            startTime: Math.round(entry.startTime),
            blockingDuration: Math.round(entry.blockingDuration ?? 0),
            renderStart: Math.round(entry.renderStart ?? 0),
            styleAndLayoutStart: Math.round(entry.styleAndLayoutStart ?? 0),
            scripts: (entry.scripts ?? []).slice(0, 12).map((sc) => ({
              url: sc.sourceURL,
              fn: sc.sourceFunctionName,
              pos: sc.sourceCharPosition,
              invoker: sc.invoker,
              execMs: Math.round(sc.executionStart),
              durMs: Math.round(sc.duration ?? 0),
              forcedMs: Math.round(sc.forcedStyleAndLayoutDuration ?? 0),
              window: sc.window,
            })),
          });
        }
      });
      loafObserver.observe({ entryTypes: ["long-animation-frame"] });
      window.__concLoafObserver = loafObserver;
    } catch {
      /* 环境不支持 long-animation-frame */
    }
    let last = performance.now();
    window.__concTimer = setInterval(() => {
      const now = performance.now();
      const drift = now - last - 200;
      if (drift > 60) window.__conc.lag.push(Math.round(drift));
      last = now;
      if (performance.memory) {
        window.__conc.heap.push(
          Math.round((performance.memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10,
        );
      }
    }, 200);
  });
}

async function main() {
  checkPrereqs();
  ensureElectronMain();
  await ensureDevServer();

  const stressSessions = Math.max(0, Number(process.env.STRESS_SESSIONS ?? 0) || 0);
  // 诊断档：只开/只发前 N 个会话（定位单条可见流 vs 多条后台流的成本）
  const normalSessions = Math.max(
    1,
    Math.min(
      SESSION_COUNT,
      Number(process.env.PROMPT_SESSIONS ?? SESSION_COUNT) || SESSION_COUNT,
    ),
  );
  const expectedCompletions =
    stressSessions > 0 ? stressSessions : normalSessions;
  const base = mkdtempSync(join(tmpdir(), "kova-e2e-concurrency-perf-"));
  const repoDir = makeRepo(base);
  const mock = await startMockProvider();
  const dataDir = join(base, "data");
  mkdirSync(dataDir, { recursive: true });
  const seedCount = Math.max(SESSION_COUNT, stressSessions);
  execFileSync(
    bunBin,
    [join(scriptDir, "e2e-concurrency-perf-seed.ts"), dataDir, repoDir, mock.baseUrl],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        SEED_SESSIONS: String(seedCount),
        // 50 会话压力档用短历史：成本在并发流/主进程/运行时，不在单会话转录体积
        ...(stressSessions > 0
          ? { SEED_HISTORY_TURNS: "20", SEED_TOOL_BYTES: "2048" }
          : {}),
      },
    },
  );

  let app = null;
  let page = null;
  let passed = false;
  const result = {
    sessions: stressSessions > 0 ? stressSessions : normalSessions,
    promptStreamMs: PROMPT_STREAM_MS,
    ...(stressSessions > 0 ? { stressSessions } : {}),
  };
  try {
    const launched = await launchApp(dataDir);
    app = launched.app;
    page = launched.page;

    const expandSidebarGroups = async () => {
      const selector = "[data-project-drop-id], [data-project-drop]";
      for (let round = 0; round < 3; round += 1) {
        const headers = await page.locator(selector).all();
        for (const header of headers) {
          const expanded = await header.getAttribute("aria-expanded").catch(() => null);
          if (expanded === "false") await header.click().catch(() => {});
        }
        await sleep(250);
      }
    };
    await expandSidebarGroups();

    const sentAt = [];
    const heapAfterOpen = [];
    let profileStartAt = null;
    /** 强制 GC 后再读堆：区分「controller 真常驻」与「快照解析的垃圾未收」 */
    const cdp = await page.context().newCDPSession(page).catch(() => null);
    const forceGc = async () => {
      if (cdp) await cdp.send("HeapProfiler.collectGarbage").catch(() => {});
    };
    if (stressSessions > 0) {
      // 50 会话压力档：打开一个 lead 会话（建立 watch set，重行按订阅裁剪），
      // 再用 pi_prompt 直接并发派发 N 个后台会话（模拟团队/子代理会话）。
      const lead = page
        .locator('[data-slot="aui_thread-list-item"]', {
          hasText: `并发性能 ${seedCount}`,
        })
        .first();
      await lead.waitFor({ state: "visible", timeout: 20_000 });
      await lead.click();
      await sleep(1500);
      await installRendererProbes(page);
      const promptStart = Date.now();
      await page.evaluate(
        async ({ n, cwd }) => {
          const jobs = [];
          for (let i = 0; i < n; i += 1) {
            const sid = `e2e-concurrency-${i + 1}`;
            jobs.push(
              window.kovaHost.invoke("pi_prompt", {
                requestId: `stress-${i + 1}-${Date.now()}`,
                text: `压力测试 ${i + 1}：请输出一段较长的流式回复`,
                threadId: sid,
                sessionId: sid,
                cwd,
                remote: null,
                attachments: [],
                steer: false,
              }),
            );
          }
          await Promise.all(jobs);
        },
        { n: stressSessions, cwd: repoDir },
      );
      sentAt.push(promptStart);
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && mock.requests.length < stressSessions) {
        await sleep(200);
      }
      console.log(
        `[e2e] stress prompts fired: mock requests ${mock.requests.length}/${stressSessions}`,
      );
      result.heapAfterOpen = heapAfterOpen;
    } else {
    // 先把 4 个会话都冷开（各一次全量快照），再重置探针：下面的 longtask/
    // 堆峰值只统计「4 条流并发」的稳态窗口，不被冷开的整份解析污染。
    for (let i = 0; i < normalSessions; i += 1) {
      const title = `并发性能 ${i + 1}`;
      const row = page
        .locator('[data-slot="aui_thread-list-item"]', { hasText: title })
        .first();
      await row.waitFor({ state: "visible", timeout: 20_000 });
      await row.click();
      await sleep(1200);
      await forceGc();
      heapAfterOpen.push(
        await page.evaluate(() => {
          const m = performance.memory;
          return m ? Math.round((m.usedJSHeapSize / (1024 * 1024)) * 10) / 10 : null;
        }),
      );
    }
    result.heapAfterOpen = heapAfterOpen;

    // renderer 探针：长任务、事件循环漂移、堆（从发 prompt 前开始记）
    await installRendererProbes(page);
    if (process.env.CPU_PROFILE === "1" && cdp) {
      await cdp.send("Profiler.enable").catch(() => {});
      await cdp.send("Profiler.setSamplingInterval", { interval: 500 }).catch(() => {});
      await cdp.send("Profiler.start").catch(() => {});
      profileStartAt = await page.evaluate(() => {
        window.__conc.profileStartAt = performance.now();
        return window.__conc.profileStartAt;
      });
    }

    // 4 个会话已经在 controller 缓存里：依次切换并发 prompt（每条流 ~20s）
    for (let i = 0; i < normalSessions; i += 1) {
      const title = `并发性能 ${i + 1}`;
      const row = page
        .locator('[data-slot="aui_thread-list-item"]', { hasText: title })
        .first();
      await row.waitFor({ state: "visible", timeout: 20_000 });
      await row.click();
      await sleep(700);

      // 首启模型选择兜底（seed 已写 pi.model，正常不出现）
      const picker = page.getByText("请选择模型", { exact: true }).first();
      if (await picker.isVisible().catch(() => false)) {
        await picker.click().catch(() => {});
        await sleep(600);
        await page.getByText("Mock Model", { exact: true }).last().click().catch(() => {});
        await sleep(700);
      }

      const editor = page.locator(".cm-content").first();
      await editor.waitFor({ state: "visible", timeout: 20_000 });
      await editor.click();
      await page.keyboard.type(`并发测试 ${i + 1}：请输出一段较长的流式回复`, {
        delay: 6,
      });
      await page.keyboard.press("Enter");
      sentAt.push(Date.now());
      await page
        .evaluate(() => window.__conc?.sends?.push(performance.now()))
        .catch(() => {});

      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && mock.requests.length < i + 1) {
        await sleep(100);
      }
      assert(
        mock.requests.length >= i + 1,
        `mock never received prompt ${i + 1} (got ${mock.requests.length})`,
      );
      console.log(`[e2e] prompt ${i + 1}/${normalSessions} sent`);
    }
    }

    result.sentAt = sentAt;

    // 采样 CPU/内存，直到 4 条流都结束 + 5s 收尾快照
    const samples = [];
    const sampleStart = Date.now();
    let sampling = true;
    const sampleLoop = (async () => {
      while (sampling) {
        const t0 = Date.now();
        try {
          const r = await page.evaluate(async () => {
            const res = await window.kovaHost.invoke("resource_sample", {});
            if (!res?.ok) return { error: res?.error ?? "resource_sample failed" };
            return res.value;
          });
          samples.push({
            at: Date.now() - sampleStart,
            latencyMs: Date.now() - t0,
            sysCpu: r.sysCpu,
            appCpu: r.appCpu,
            appMem: r.appMem,
            groups: Array.isArray(r.groups)
              ? r.groups.map((g) => ({
                  id: g.id,
                  count: g.count,
                  cpu: g.cpu,
                  mem: g.mem,
                }))
              : [],
          });
        } catch (error) {
          samples.push({
            at: Date.now() - sampleStart,
            latencyMs: Date.now() - t0,
            error: String(error).slice(0, 200),
          });
        }
        await sleep(1000);
      }
    })();

    const runDeadline = Date.now() + 90_000;
    while (Date.now() < runDeadline && mock.completed < expectedCompletions) {
      await sleep(500);
    }
    assert(
      mock.completed >= expectedCompletions,
      `mock streams completed ${mock.completed}/${expectedCompletions}`,
    );
    await sleep(5_000); // 等 finish/checkpoint settle 的收尾快照落地
    sampling = false;
    await sampleLoop;
    result.samples = samples;
    const toolLatencyRows = [...mock.toolLatencies];
    result.mock = {
      requests: mock.requests.map((r) => ({
        n: r.n,
        prompt: r.prompt.slice(0, 60),
        streamMs: r.streamMs,
        bytes: r.bytes,
        tool: r.tool,
      })),
      completed: mock.completed,
      wallMs: Date.now() - sampleStart,
      maxActive: mock.maxActive,
    };
    if (TOOLS_MODE) {
      const byTool = {};
      for (const row of toolLatencyRows) {
        const bucket = (byTool[row.tool] ??= { count: 0, totalMs: 0, maxMs: 0 });
        bucket.count += 1;
        bucket.totalMs += row.ms;
        bucket.maxMs = Math.max(bucket.maxMs, row.ms);
      }
      for (const bucket of Object.values(byTool)) {
        bucket.avgMs = Math.round(bucket.totalMs / Math.max(1, bucket.count));
      }
      result.tools = {
        mode: true,
        requests: mock.requests.length,
        latency: {
          count: toolLatencyRows.length,
          maxMs: toolLatencyRows.reduce((m, r) => Math.max(m, r.ms), 0),
          avgMs: Math.round(
            toolLatencyRows.reduce((s, r) => s + r.ms, 0) /
              Math.max(1, toolLatencyRows.length),
          ),
          byTool,
        },
        maxActiveProviderRequests: mock.maxActive,
      };
    }

    await forceGc();
    result.renderer = await page.evaluate(() => {
      clearInterval(window.__concTimer);
      const long = window.__conc?.long ?? [];
      const lag = window.__conc?.lag ?? [];
      const heap = window.__conc?.heap ?? [];
      const retained = performance.memory
        ? Math.round((performance.memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10
        : null;
      return {
        longTasks: {
          count: long.length,
          maxMs: long.reduce((m, v) => Math.max(m, v), 0),
          totalMs: long.reduce((s, v) => s + v, 0),
        },
        longTaskAttribution: window.__conc?.longAttr ?? [],
        probeStart: window.__conc?.probeStart ?? null,
        sends: window.__conc?.sends ?? [],
        longAnimationFrames: (window.__conc?.loaf ?? [])
          .slice()
          .sort((a, b) => b.duration - a.duration)
          .slice(0, 20),
        eventLoopLag: {
          count: lag.length,
          maxMs: lag.reduce((m, v) => Math.max(m, v), 0),
        },
        heapMb: {
          start: heap[0] ?? null,
          max: heap.reduce((m, v) => Math.max(m, v), 0),
          end: heap.at(-1) ?? null,
          retainedAfterGc: retained,
        },
        dom: {
          messages: document.querySelectorAll("[data-message-id]").length,
          animatedSpans: document.querySelectorAll("[data-sd-animate]").length,
          streamdownRoots: document.querySelectorAll(".aui-md").length,
          paragraphs: document.querySelectorAll(".aui-md p").length,
          allElements: document.querySelectorAll("*").length,
        },
      };
    });

    if (process.env.CPU_PROFILE === "1" && cdp) {
      try {
        const { profile } = await cdp.send("Profiler.stop");
        result.profileStartAt = profileStartAt;
        if (process.env.CPU_PROFILE_OUT) {
          writeFileSync(
            process.env.CPU_PROFILE_OUT,
            JSON.stringify({ profile, profileStartAt, longTasks: result.renderer?.longTaskAttribution, loaf: result.renderer?.longAnimationFrames }),
          );
        }
        result.cpuProfile = summarizeCpuProfile(profile);
      } catch (error) {
        result.cpuProfile = { error: String(error).slice(0, 200) };
      }
    }
    result.consoleErrors = launched.consoleErrors.slice(0, 20);

    const bodyText = await page.evaluate(() => document.body.innerText);
    result.uiHasReply = bodyText.includes("并发回复");
    passed = true;
    console.log("[e2e] run complete; closing app to flush logs ...");
  } finally {
    try {
      await app?.close();
    } catch {
      /* ignore */
    }
    await sleep(800);
    const piLog =
      findLatestLog(dataDir, "kova-worker.log") ??
      findLatestLog(dataDir, "pi-agent.log");
    const appLog = findLatestLog(dataDir, "app.log");
    const piText = piLog ? readFileSync(piLog, "utf8") : "";
    const appText = appLog ? readFileSync(appLog, "utf8") : "";
    const snapshots = parseSnapshotLog(piText);
    result.snapshotLog = { file: piLog, ...summarizeSnapshots(snapshots) };
    const deltaEntries = result.snapshotLog.entries.filter((e) => e.mode === "delta");
    result.snapshotDelta = {
      count: deltaEntries.length,
      totalPayload: deltaEntries.reduce((sum, e) => sum + e.payload, 0),
      maxPayload: deltaEntries.reduce((max, e) => Math.max(max, e.payload), 0),
    };
    result.snapshotSends = summarizeSends(parseSnapshotSends(piText));
    result.slowSnapshotLines = piText
      .split("\n")
      .filter((line) => line.includes("[slow] thread_snapshot"))
      .slice(-10);
    result.slowOps = parseSlowOps(appText).slice(-20);
    console.log(JSON.stringify(result, null, 2));

    stopDevServer();
    mock.server.close();

    const snapshotsOk = (result.snapshotLog?.total ?? 0) > 0;
    const deltaOk =
      stressSessions > 0 ||
      (result.snapshotDelta.count >= normalSessions &&
        result.snapshotDelta.maxPayload < 300_000 &&
        result.snapshotLog.full <= normalSessions + 1);
    if ((passed && snapshotsOk && deltaOk) || keep) {
      if (keep) console.error(`[e2e] kept sandbox for diagnosis: ${base}`);
      else {
        try {
          rmSync(base, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    } else {
      console.error(`[e2e] kept sandbox for diagnosis: ${base}`);
    }
    if (!snapshotsOk) throw new Error("no [snapshot] debug lines recorded");
    if (!deltaOk) {
      throw new Error(
        `incremental snapshot not active: delta=${result.snapshotDelta.count} maxDeltaPayload=${result.snapshotDelta.maxPayload} full=${result.snapshotLog.full}`,
      );
    }
  }
}

await main();

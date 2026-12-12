#!/usr/bin/env node
/**
 * 语音输入冒烟 e2e（隔离数据目录 + 真实渲染层 + 真实 Electron 主进程 + 源码 sidecar）：
 *   bun apps/electron/scripts/e2e-voice-smoke.mjs
 *   或 bun run --filter kova-electron-main e2e:voice-smoke
 *
 * 隔离性：
 * - KOVA_DATA_DIR / KOVA_CREDENTIALS_FILE 指向临时沙箱（每次全新）；
 * - HOME/USERPROFILE 也指向临时目录；
 * - 渲染层优先复用已在跑的 next dev，没有则自动拉起，结束后只杀自己拉起的；
 * - 失败保留数据目录与截图（KEEP=1 强制保留）。
 *
 * 覆盖（无模型下载，秒级完成）：
 *  1. IPC voice_local_status：模型目录 5 条（Qwen3/SenseVoice/Dolphin/Whisper×2）
 *  2. IPC voice_local_transcribe：未知模型 / 未安装模型都给出明确错误
 *  3. sidecar 命令面：set_stt → get_stt 往返；transcribe 经 mock 远程服务回文本
 *  4. UI：composer 有麦克风按钮（capabilities.dictation 已随 adapter 打开）
 *  5. UI：本地模型未下载时点麦克风 → 「未下载」提示，录音态即结束
 *
 * 假麦克风：launch args 带 --use-fake-device/--use-fake-ui-for-media-stream。
 * 前置：依赖已安装（playwright-core / electron）、bun 在 PATH（或 BUN_BIN）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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

/** 本地 mock 转写服务（OpenAI 兼容 /audio/transcriptions 的最小实现） */
async function startMockStt() {
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "mock 转写成功" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => server.close(),
  };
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

function buildElectronMain() {
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

function launch(dataDir, homeDir) {
  return _electron.launch({
    executablePath: electronPath,
    args: [
      ".",
      "--dev",
      `--kova-e2e=${dataDir}`,
      // 假麦克风：无真实设备也能走完采集链路
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
    ],
    cwd: electronDir,
    env: {
      ...process.env,
      KOVA_DATA_DIR: dataDir,
      KOVA_CREDENTIALS_FILE: join(dataDir, "shared-credentials.json"),
      KOVA_RUN_LEASE_DIR: join(dataDir, "run-leases"),
      HOME: homeDir,
      USERPROFILE: homeDir,
      KOVA_WORKER_BIN: bunBin,
      KOVA_WORKER_ARGS: JSON.stringify(["src/index.ts"]),
      KOVA_WORKER_CWD: sidecarDir,
      KOVA_DEV_URL: devUrl,
      KOVA_SECRET_BACKEND: "file",
    },
    timeout: 60_000,
  });
}

/** 44 字节头 + 少量样本的最小 WAV（base64），非空即可过协议校验 */
function wavBase64() {
  const frames = 1600; // 16k 单声道 0.1s
  const buf = Buffer.alloc(44 + frames * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + frames * 2, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / 16000) * 8000), 44 + i * 2);
  }
  return buf.toString("base64");
}

async function openApp(dataDir, homeDir) {
  const app = await launch(dataDir, homeDir);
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
  await sleep(2200);
  try {
    await page.getByRole("button", { name: "知道了", exact: true }).click({ timeout: 1500 });
    await sleep(400);
  } catch {
    /* 未弹 */
  }
  return { app, page };
}

async function closeApp(a) {
  await Promise.race([
    a.close(),
    sleep(15_000).then(() => {
      throw new Error("app.close timeout");
    }),
  ]);
}

const MODEL_IDS = [
  "qwen3-asr-0.6b-int8",
  "sense-voice-int8",
  "dolphin-base-int8",
  "whisper-base",
  "whisper-turbo",
];

async function main() {
  checkPrereqs();
  await ensureDevServer();
  buildElectronMain();
  const mock = await startMockStt();

  const base = mkdtempSync(join(tmpdir(), "kova-voice-smoke-"));
  const dataDir = join(base, "data");
  const homeDir = join(base, "home");
  const shotsDir = join(base, "shots");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(shotsDir, { recursive: true });

  let app = null;
  try {
    const opened = await openApp(dataDir, homeDir);
    app = opened.app;
    const page = opened.page;
    await page.waitForFunction(() => Boolean(window.kovaHost), { timeout: 30_000 });

    const invoke = (cmd, args) =>
      page.evaluate(([cmd, args]) => window.kovaHost.invoke(cmd, args), [cmd, args]);
    const piRequest = (args) =>
      page.evaluate((args) => window.kovaHost.invoke("pi_request", args), args);

    /* 1. 模型目录 */
    const status = await invoke("voice_local_status", {});
    assert(status.ok, `voice_local_status failed: ${status.error}`);
    const ids = status.value.models.map((m) => m.spec.id).sort();
    assert(
      JSON.stringify(ids) === JSON.stringify([...MODEL_IDS].sort()),
      `模型目录不符: ${ids.join(",")}`,
    );
    console.log("[smoke] 模型目录 OK:", ids.join(","));

    /* 2. 转写错误路径 */
    const unknown = await invoke("voice_local_transcribe", {
      modelId: "no-such-model",
      pcm16: wavBase64(),
    });
    assert(!unknown.ok && /unknown speech model/.test(unknown.error), `未知模型未拦截: ${unknown.error}`);
    const missing = await invoke("voice_local_transcribe", {
      modelId: "sense-voice-int8",
      pcm16: wavBase64(),
    });
    assert(!missing.ok && /not installed/.test(missing.error), `未安装模型未拦截: ${missing.error}`);
    console.log("[smoke] 转写错误路径 OK");

    /* 3. sidecar 命令面：mock 远程服务往返 */
    const set = await piRequest({
      payload: {
        type: "set_stt",
        settings: {
          enabled: true,
          provider: "custom",
          localModelId: "sense-voice-int8",
          remote: { baseUrl: mock.baseUrl, model: "whisper-1", language: "", prompt: "" },
          requestTimeoutMs: 30_000,
        },
      },
    });
    assert(set.ok, `set_stt failed: ${set.error}`);
    const got = await piRequest({ payload: { type: "get_stt" } });
    assert(got.ok, `get_stt failed: ${JSON.stringify(got).slice(0, 300)}`);
    const gotValue = typeof got.value === "string" ? JSON.parse(got.value) : got.value;
    assert(gotValue.settings, `get_stt 载荷异常: ${JSON.stringify(gotValue).slice(0, 300)}`);
    const wav = wavBase64();
    const transcribed = await piRequest({
      payload: { type: "transcribe", audio: wav, mimeType: "audio/wav" },
    });
    const trValue = typeof transcribed.value === "string" ? JSON.parse(transcribed.value) : transcribed.value;
    assert(trValue.text === "mock 转写成功", `远程转写不符: ${JSON.stringify(trValue)}`);
    console.log("[smoke] sidecar 远程代理 OK");

    /* 4. UI：麦克风按钮存在 */
    const mic = page.locator(".aui-composer-dictate");
    assert((await mic.count()) === 1, "composer 麦克风按钮不存在");
    console.log("[smoke] 麦克风按钮 OK");

    /* 5. UI：本地模型未下载时点击 → 「未下载」提示 */
    // 配置回本地（默认），让 adapter 走「模型未下载」分支
    await piRequest({ payload: { type: "set_stt", settings: {
      enabled: true,
      provider: "local",
      localModelId: "sense-voice-int8",
      remote: { baseUrl: "", model: "whisper-1", language: "", prompt: "" },
      requestTimeoutMs: 30_000,
    } } });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.kovaHost), { timeout: 30_000 });
    await sleep(1800);
    await mic.first().click();
    await sleep(1200);
    const body = await page.locator("body").innerText();
    assert(body.includes("本地语音模型未下载"), "未下载提示未出现");
    // 录音态即结束（失败路径不进入 running）
    assert((await page.locator(".aui-composer-stop-dictation").count()) === 0, "失败后录音态未结束");
    console.log("[smoke] 未下载提示 OK");
    await page.screenshot({ path: join(shotsDir, "voice-smoke.png") });

    console.log("[e2e] 语音冒烟全部通过");
  } catch (err) {
    console.error("[e2e] FAILED:", err);
    if (keep) console.error(`[e2e] 沙箱保留: ${join(base, "data")}`);
    process.exitCode = 1;
  } finally {
    mock.close();
    if (app) await closeApp(app).catch(() => {});
    if (!keep) rmSync(base, { recursive: true, force: true });
    stopDevServer();
  }
}

function checkPrereqs() {
  if (!existsSync(electronPath)) throw new Error(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) {
    throw new Error("bun not found as an absolute path (set BUN_BIN)");
  }
}

await main();

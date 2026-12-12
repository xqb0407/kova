#!/usr/bin/env node
/**
 * 语音输入端到端 e2e（重：真实下载 80MB 模型 + 真实 sherpa-onnx 推理）：
 *   bun apps/electron/scripts/e2e-voice.mjs
 *   或 bun run --filter kova-electron-main e2e:voice
 *
 * 覆盖：
 *  1. voice_local_download 走真实 GitHub release 下载 → 大小/sha256 校验 → 解压落位
 *  2. 「只保留一个本地模型」：装好后其它模型目录被裁掉
 *  3. voice_local_transcribe：归档自带 test_wavs 真实语音 → 文本非空
 *  4. voice_local_delete：目录删除、状态回未安装
 *
 * 隔离性：KOVA_DATA_DIR / KOVA_CREDENTIALS_FILE / HOME 全部指向临时沙箱；
 * 失败保留沙箱与截图（KEEP=1）。网络不通或不想下 80MB 时不要跑本脚本。
 * 前置：依赖已安装（playwright-core / electron）、bun 在 PATH（或 BUN_BIN）。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const sidecarDir = join(repo, "apps", "sidecar", "pi-agent");
const devUrl = process.env.KOVA_DEV_URL ?? "http://localhost:3000";
const keep = process.env.KEEP === "1";
const DOWNLOAD_TIMEOUT_MS = 12 * 60 * 1000;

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

function buildElectronMain() {
  console.log("[e2e] building electron main ...");
  execFileSync("node", ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

function launch(dataDir, homeDir) {
  return _electron.launch({
    executablePath: electronPath,
    args: [".", "--dev", `--kova-e2e=${dataDir}`],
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

const DOLPHIN_ID = "dolphin-base-int8";
const DOLPHIN_BYTES = 80_671_385;

/** 从已安装模型目录找归档自带示例 wav */
function findSampleWav(modelPath) {
  const wavDir = join(modelPath, "test_wavs");
  if (!existsSync(wavDir)) return null;
  const wavs = readdirSync(wavDir).filter((name) => name.endsWith(".wav"));
  return wavs.length > 0 ? join(wavDir, wavs[0]) : null;
}

/** wav → 裸 PCM16 base64（与渲染层投喂路径同形） */
function pcm16Base64(wavPath) {
  const buf = readFileSync(wavPath);
  // 标准 44 字节 RIFF 头；sherpa 测试音频是 16k mono 16-bit
  const header = buf.readUInt32LE(24);
  if (header !== 16000) throw new Error(`unexpected sample rate ${header}`);
  return Buffer.from(buf.subarray(44)).toString("base64");
}

/**
 * 本地镜像 mock：对任何路径 302 重定向到真实归档地址。作为「下载源前缀」
 * 使用即可覆盖完整镜像链路（前缀解析 → 打镜像 → 跟随重定向 → 校验解压），
 * 而不必自建真实归档存储。
 */
async function startMirrorRedirect(targetUrl) {
  const { createServer } = await import("node:http");
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    res.writeHead(302, { location: targetUrl });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const prefix = `http://127.0.0.1:${server.address().port}`;
  return {
    prefix,
    hits: () => hits,
    close: () => server.close(),
  };
}

async function main() {
  if (!existsSync(electronPath)) throw new Error(`electron binary not found: ${electronPath}`);
  await ensureDevServer();
  buildElectronMain();

  const base = mkdtempSync(join(tmpdir(), "kova-voice-e2e-"));
  const dataDir = join(base, "data");
  const homeDir = join(base, "home");
  const shotsDir = join(base, "shots");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(shotsDir, { recursive: true });

  let app = null;
  let mirror = null;
  try {
    const opened = await openApp(dataDir, homeDir);
    app = opened.app;
    const page = opened.page;
    await page.waitForFunction(() => Boolean(window.kovaHost), { timeout: 30_000 });

    const invoke = (cmd, args) =>
      page.evaluate(([cmd, args]) => window.kovaHost.invoke(cmd, args), [cmd, args]);

    /* 1. 下载 Dolphin：走「镜像前缀（本地 302 mock）→ 官方归档」完整链路 */
    const status0 = await invoke("voice_local_status", {});
    const dolphinSpec = status0.value.models.find((m) => m.spec.id === DOLPHIN_ID);
    mirror = await startMirrorRedirect(dolphinSpec.spec.archiveUrl);
    const started = await invoke("voice_local_download", {
      modelId: DOLPHIN_ID,
      mirror: mirror.prefix,
    });
    assert(started.ok && started.value.started, `download 未受理: ${JSON.stringify(started)}`);
    console.log("[e2e] 下载已受理（经镜像 mock 重定向），等待安装完成 ...");
    const deadline = Date.now() + DOWNLOAD_TIMEOUT_MS;
    let lastLine = "";
    while (Date.now() < deadline) {
      await sleep(3000);
      const status = await invoke("voice_local_status", {});
      assert(status.ok, `status failed: ${status.error}`);
      const dolphin = status.value.models.find((m) => m.spec.id === DOLPHIN_ID);
      const line =
        dolphin.state.status === "downloading"
          ? `downloading ${dolphin.state.receivedBytes}/${dolphin.state.totalBytes}`
          : dolphin.state.status === "failed"
            ? `failed: ${dolphin.state.error}`
            : dolphin.state.status;
      if (line !== lastLine) {
        console.log(`[e2e] ${line}`);
        lastLine = line;
      }
      if (dolphin.state.status === "installed" || dolphin.state.status === "failed") {
        assert(dolphin.state.status === "installed", `下载/安装失败: ${line}`);
        break;
      }
    }
    assert(mirror.hits() > 0, "镜像 mock 未被请求（前缀未生效）");
    console.log(`[e2e] 镜像链路 OK（mock 命中 ${mirror.hits()} 次）`);

    /* 2. 只保留一个：其它模型应被裁掉 */
    const after = await invoke("voice_local_status", {});
    const others = after.value.models.filter(
      (m) => m.spec.id !== DOLPHIN_ID && m.state.status !== "not-installed",
    );
    assert(others.length === 0, `旧模型未被裁掉: ${others.map((m) => m.spec.id).join(",")}`);
    console.log("[e2e] 只保留一个本地模型 OK");

    /* 3. 真实转写：归档自带示例音频 */
    const dolphin = after.value.models.find((m) => m.spec.id === DOLPHIN_ID);
    const wavPath = findSampleWav(dolphin.state.path);
    assert(wavPath, "归档内未找到 test_wavs 示例音频");
    const pcm16 = pcm16Base64(wavPath);
    const result = await invoke("voice_local_transcribe", { modelId: DOLPHIN_ID, pcm16 });
    assert(result.ok, `transcribe failed: ${result.error}`);
    const text = String(result.value.text ?? "").trim();
    assert(text.length > 0, `转写文本为空: ${JSON.stringify(result.value)}`);
    console.log(`[e2e] 真实转写 OK: "${text.slice(0, 60)}"`);
    await page.screenshot({ path: join(shotsDir, "voice-e2e.png") });

    /* 4. 删除模型 */
    const deleted = await invoke("voice_local_delete", { modelId: DOLPHIN_ID });
    assert(deleted.ok, `delete failed: ${deleted.error}`);
    const final = await invoke("voice_local_status", {});
    const finalDolphin = final.value.models.find((m) => m.spec.id === DOLPHIN_ID);
    assert(finalDolphin.state.status === "not-installed", "删除后状态未复位");
    const modelDir = dolphin.state.path;
    assert(!existsSync(modelDir), "模型目录未删除");
    console.log("[e2e] 删除模型 OK");

    console.log("[e2e] 语音端到端全部通过");
  } catch (err) {
    console.error("[e2e] FAILED:", err);
    if (keep) console.error(`[e2e] 沙箱保留: ${join(base, "data")}`);
    process.exitCode = 1;
  } finally {
    mirror?.close();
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

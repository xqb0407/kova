#!/usr/bin/env node
/**
 * 崩溃恢复 E2E 套件：一次起 Next dev，顺序跑多个模式。
 *   node apps/electron/scripts/e2e-crash-recovery-suite.mjs auto tool appquit
 *   node apps/electron/scripts/e2e-crash-recovery-suite.mjs manual off
 *
 * 设计：Next dev 只起一次（各模式复用 KOVA_DEV_URL），任一模式失败即停并
 * 返回该退出码；末尾无论成败都停掉自己拉起的 dev server。
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const desktopDir = join(repo, "apps", "desktop");
const e2eScript = join(scriptDir, "e2e-crash-recovery.mjs");
const devPort = Number(process.env.KOVA_E2E_PORT ?? 3108);
const devUrl = process.env.KOVA_DEV_URL ?? `http://localhost:${devPort}`;
const keepDevServer = process.env.KEEP_DEV_SERVER === "1";

const ALLOWED = new Set(["auto", "manual", "off", "appquit", "tool"]);
const modes = process.argv.slice(2).filter((m) => ALLOWED.has(m));
if (modes.length === 0) {
  console.error(
    `usage: node ${dirname(e2eScript)}/e2e-crash-recovery-suite.mjs <auto|manual|off|appquit|tool>...`,
  );
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function reachable() {
  try {
    const res = await fetch(devUrl, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

let nextProc = null;
async function ensureDevServer() {
  if (await reachable()) {
    console.log(`[e2e-suite] reuse dev server: ${devUrl}`);
    return;
  }
  const nextBin = join(desktopDir, "node_modules", ".bin", "next");
  if (!existsSync(nextBin)) {
    throw new Error(`next binary not found: ${nextBin} (run bun install)`);
  }
  console.log(`[e2e-suite] starting next dev on ${devUrl} ...`);
  nextProc = spawn(nextBin, ["dev", "-p", String(devPort)], {
    cwd: desktopDir,
    stdio: "inherit",
    detached: process.platform !== "win32",
  });
  for (let i = 0; i < 150; i += 1) {
    if (await reachable()) {
      console.log("[e2e-suite] next dev ready");
      return;
    }
    await sleep(1000);
  }
  throw new Error(`next dev not reachable at ${devUrl} within 150s`);
}

function stopDevServer() {
  if (!nextProc || keepDevServer) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/T", "/F", "/PID", String(nextProc.pid)], { stdio: "ignore" });
    } else {
      process.kill(-nextProc.pid, "SIGTERM");
    }
  } catch {
    /* already gone */
  }
  nextProc = null;
}

async function main() {
  await ensureDevServer();
  let failed = 0;
  for (const mode of modes) {
    console.log(`\n[e2e-suite] ===== ${mode} =====`);
    const result = spawnSync(process.execPath, [e2eScript], {
      cwd: repo,
      env: {
        ...process.env,
        KOVA_DEV_URL: devUrl,
        CRASH_RECOVERY_MODE: mode,
      },
      stdio: "inherit",
    });
    if (result.status !== 0) {
      failed = result.status ?? 1;
      console.error(`[e2e-suite] mode ${mode} failed (status ${result.status})`);
      break;
    }
    console.log(`[e2e-suite] mode ${mode} passed`);
  }
  const hadDevServer = nextProc !== null;
  stopDevServer();
  if (hadDevServer && !keepDevServer) {
    // SIGTERM 后等 dev server 真正退出/释放端口与 Next 单实例锁：
    // 下一步（review-summary）会起自己的 dev server，避免撞 EADDRINUSE / 锁。
    for (let i = 0; i < 50; i += 1) {
      if (!(await reachable())) break;
      await sleep(100);
    }
    await sleep(300);
  }
  process.exit(failed);
}

main().catch((error) => {
  console.error(`[e2e-suite] FAIL: ${error?.stack ?? error}`);
  stopDevServer();
  process.exit(1);
});

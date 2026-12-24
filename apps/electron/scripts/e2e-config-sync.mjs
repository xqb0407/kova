#!/usr/bin/env node
/**
 * 配置同步 E2E（隔离数据目录 + 隔离 HOME + 真实 Electron 渲染层 + 真实 sidecar）：
 *   node apps/electron/scripts/e2e-config-sync.mjs
 *   或 bun run --filter kova-electron-main e2e:config-sync
 *
 * 覆盖：设置 → 备份与存储 → 配置同步：
 *  1. 导出配置包（系统对话框由主进程 stub 指向临时路径）：默认脱敏，不含明文凭据；
 *  2. 修改本地技能/命令/钩子制造差异 → 选择文件 → 预览差异（update）；
 *  3. 应用所选条目：恢复技能原文（保留额外 frontmatter 与目录形态）/命令；
 *     钩子合并保留本地真实命令；覆盖项写入备份目录。
 *
 * 隔离提醒：KOVA_DATA_DIR 为临时目录，启动实例必须同时设 KOVA_CREDENTIALS_FILE
 * （见下方 launch 的 env），避免覆盖开发机 ~/.kova/credentials.json。
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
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
  nextProc = spawn(bunBin, ["run", "--filter", "desktop", "dev"], {
    cwd: repo,
    stdio: "inherit",
    detached: process.platform !== "win32",
    env: { ...process.env, PATH: `${dirname(bunBin)}:${process.env.PATH ?? ""}` },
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

function checkPrereqs() {
  if (!existsSync(electronPath)) throw new Error(`electron binary not found: ${electronPath}`);
  if (!bunBin || !existsSync(bunBin)) throw new Error("bun not found as an absolute path (set BUN_BIN)");
  try {
    execFileSync(bunBin, ["--version"], { stdio: "ignore" });
  } catch {
    throw new Error(`bun is not executable: ${bunBin}`);
  }
}

function buildElectronMain() {
  console.log("[e2e] building electron main ...");
  execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: electronDir, stdio: "inherit" });
}

async function waitFor(fn, label, timeoutMs = 30_000, intervalMs = 250) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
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

function put(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

const SOURCE_SKILL = `---\nname: alpha-skill\ndescription: Alpha E2E skill\nlicense: MIT\n---\n\nAlpha E2E body.\n`;
const SOURCE_COMMAND = `---\ndescription: Hello E2E\n---\n\nSay hello.\n`;
const SOURCE_MCP = {
  mcpServers: {
    demo: {
      type: "stdio",
      command: "echo",
      args: ["demo"],
      env: { DEMO_TOKEN: "e2e-demo-secret" },
    },
  },
};
const SOURCE_HOOK = {
  id: "h1",
  name: "notify-v2",
  command: "curl -H 'Authorization: Bearer e2e-hook-secret' https://example.com/hook",
  event: "Stop",
  enabled: true,
};

async function main() {
  checkPrereqs();
  await ensureDevServer();
  buildElectronMain();

  const root = mkdtempSync(join(tmpdir(), "kova-e2e-config-sync-"));
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  const shotsDir = join(root, "shots");
  mkdirSync(join(dataDir, "skills", "alpha-skill"), { recursive: true });
  mkdirSync(join(dataDir, "commands"), { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(shotsDir, { recursive: true });
  const envPaths = {
    PI_SKILLS_DIR: join(dataDir, "skills"),
    PI_GLOBAL_COMMANDS_DIR: join(dataDir, "commands"),
    PI_SUBAGENTS_DIR: join(dataDir, "subagents"),
    PI_MCP_CONFIG: join(dataDir, "mcp.json"),
    PI_PLUGINS_DIR: join(dataDir, "plugins"),
    PI_COMPAT_SKILLS_DIR: join(dataDir, "compat-skills"),
    PI_CONFIG_SYNC_BACKUP_DIR: join(dataDir, "backups"),
  };
  put(join(envPaths.PI_SKILLS_DIR, "alpha-skill", "SKILL.md"), SOURCE_SKILL);
  put(join(envPaths.PI_GLOBAL_COMMANDS_DIR, "hello.md"), SOURCE_COMMAND);
  put(envPaths.PI_MCP_CONFIG, `${JSON.stringify(SOURCE_MCP, null, 2)}\n`);
  const exportPath = join(root, "exported.kova-config.json");

  let app = null;
  let shotIndex = 0;
  const shot = async (page, name) => {
    shotIndex += 1;
    await page.screenshot({ path: join(shotsDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`) });
  };

  try {
    app = await _electron.launch({
      executablePath: electronPath,
      args: [".", "--dev", `--kova-e2e=${dataDir}`],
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
        KOVA_SECRET_BACKEND: "file",
        HOME: homeDir,
        USERPROFILE: homeDir,
        ...envPaths,
      },
      timeout: 60_000,
    });
    const page = await app.firstWindow({ timeout: 60_000 });
    const rendererErrors = [];
    page.on("console", (m) => {
      if (m.type() === "error") rendererErrors.push(m.text().slice(0, 300));
    });
    page.on("pageerror", (e) => rendererErrors.push(`pageerror: ${String(e).slice(0, 300)}`));
    await page.waitForLoadState("domcontentloaded");
    await sleep(1600);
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
    await sleep(2000);
    const whatsNew = page.getByRole("button", { name: "知道了", exact: true });
    await whatsNew.waitFor({ timeout: 4_000 }).catch(() => {});
    if (await whatsNew.isVisible().catch(() => false)) {
      await whatsNew.click();
      await sleep(300);
    }

    // 写入钩子（走真实侧车协议），等待响应即可确认 sidecar 已就绪
    const saved = await piRequest(page, { type: "set_hooks", hooks: [SOURCE_HOOK] });
    assert(saved.type === "hooks_saved", `set_hooks failed: ${JSON.stringify(saved)}`);

    // 主进程对话框 stub：导出/导入都指向临时路径，验证真实 UI 流程而非手动对话框
    await app.evaluate(
      ({ dialog }, { savePath, openPath }) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: savePath });
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [openPath] });
      },
      { savePath: exportPath, openPath: exportPath },
    );

    // 进入设置 → 备份与存储 → 配置同步
    await page.evaluate(() =>
      window.dispatchEvent(new CustomEvent("kova:open-settings-section", { detail: "config-sync" })),
    );
    await page.getByRole("heading", { name: "配置同步", exact: true }).waitFor({ timeout: 30_000 });
    await shot(page, "config-sync-page");

    // 1) UI 导出（默认脱敏）
    await page.getByRole("button", { name: /选择位置并导出/ }).click();
    await waitFor(() => existsSync(exportPath), "config pack exported file", 20_000);
    const exportedRaw = readFileSync(exportPath, "utf8");
    assert(!exportedRaw.includes("e2e-demo-secret"), "MCP secret leaked in exported pack");
    assert(!exportedRaw.includes("e2e-hook-secret"), "hook secret leaked in exported pack");
    const exported = JSON.parse(exportedRaw);
    assert(exported.format === "kova-config", "exported pack format mismatch");
    assert(
      Array.isArray(exported.categories.skills) &&
        exported.categories.skills.some((entry) => entry.id === "alpha-skill"),
      "exported skills missing alpha-skill",
    );
    assert(
      exported.categories.commands?.some((entry) => entry.id === "hello.md"),
      "exported commands missing hello.md",
    );
    assert(
      exported.categories.hooks?.some((entry) => entry.id === "h1"),
      "exported hooks missing h1",
    );
    assert(
      exported.categories.mcpServers?.[0]?.def?.env?.DEMO_TOKEN === "<redacted>",
      "MCP env not redacted",
    );
    console.log("[e2e] export OK");

    // 2) 制造本地差异：命令/技能被改旧，钩子改名（命令保留本地真实值）
    put(join(envPaths.PI_SKILLS_DIR, "alpha-skill", "SKILL.md"), `---\nname: alpha-skill\ndescription: Alpha E2E skill\n---\n\nStale alpha body.\n`);
    put(join(envPaths.PI_GLOBAL_COMMANDS_DIR, "hello.md"), "stale command\n");
    put(
      envPaths.PI_MCP_CONFIG,
      `${JSON.stringify({ mcpServers: { demo: { type: "stdio", command: "echo", args: ["stale"], env: { DEMO_TOKEN: "e2e-demo-secret" } } } }, null, 2)}\n`,
    );
    const savedOld = await piRequest(page, {
      type: "set_hooks",
      hooks: [{ ...SOURCE_HOOK, name: "notify-old" }],
    });
    assert(savedOld.type === "hooks_saved", "set_hooks old failed");

    // 3) UI 选择文件 → 预览 diff → 应用
    await page.getByRole("button", { name: "选择配置文件…", exact: true }).click();
    await waitFor(
      async () => (await page.locator("body").innerText()).includes("exported.kova-config.json"),
      "exported file selected in UI",
      15_000,
    );
    await page.getByRole("button", { name: "预览差异", exact: true }).click();
    await waitFor(
      async () => (await page.locator("body").innerText()).includes("差异预览"),
      "preview diff rendered",
      20_000,
    );
    const bodyAfterPreview = await page.locator("body").innerText();
    assert(bodyAfterPreview.includes("hello.md"), "preview missing command item");
    assert(bodyAfterPreview.includes("alpha-skill"), "preview missing skill item");
    assert(bodyAfterPreview.includes("h1"), "preview missing hook item");
    assert(bodyAfterPreview.includes("更新"), "preview should show update status");
    await shot(page, "preview");

    await page.getByRole("button", { name: "应用所选条目", exact: true }).click();
    await waitFor(
      async () => (await page.locator("body").innerText()).includes("应用结果"),
      "apply result rendered",
      20_000,
    );
    await waitFor(
      () => readFileSync(join(envPaths.PI_GLOBAL_COMMANDS_DIR, "hello.md"), "utf8") === SOURCE_COMMAND,
      "command restored by apply",
      10_000,
    );
    const restoredSkill = readFileSync(join(envPaths.PI_SKILLS_DIR, "alpha-skill", "SKILL.md"), "utf8");
    assert(restoredSkill === SOURCE_SKILL, "skill raw content/frontmatter not preserved");
    assert(!existsSync(join(envPaths.PI_SKILLS_DIR, "alpha-skill.md")), "skill converted to flat file");
    const restoredMcp = JSON.parse(readFileSync(envPaths.PI_MCP_CONFIG, "utf8"));
    assert(
      JSON.stringify(restoredMcp.mcpServers?.demo?.args) === JSON.stringify(["demo"]),
      `mcp args not restored: ${JSON.stringify(restoredMcp)}`,
    );
    assert(
      restoredMcp.mcpServers?.demo?.env?.DEMO_TOKEN === "e2e-demo-secret",
      "mcp merge overwrote local real env secret",
    );

    const hooksRes = await piRequest(page, { type: "get_hooks" });
    const h1 = hooksRes.hooks?.find((hook) => hook.id === "h1");
    assert(h1?.name === "notify-v2", `hook metadata not restored: ${JSON.stringify(h1)}`);
    assert(
      String(h1?.command ?? "").includes("e2e-hook-secret"),
      "hook merge overwrote local real secret",
    );

    const backups = existsSync(envPaths.PI_CONFIG_SYNC_BACKUP_DIR)
      ? readdirSync(envPaths.PI_CONFIG_SYNC_BACKUP_DIR)
      : [];
    assert(backups.length > 0, "config sync backup dir not created");
    const backupFiles = readdirSync(join(envPaths.PI_CONFIG_SYNC_BACKUP_DIR, backups[0]), {
      recursive: true,
    }).map(String);
    assert(backupFiles.some((f) => f.endsWith(join("commands", "hello.md"))), "backup missing command");
    assert(backupFiles.some((f) => f.endsWith(join("mcpServers", "mcp.json"))), "backup missing mcp");
    const backupCmd = backupFiles.find((f) => f.endsWith(join("commands", "hello.md")));
    assert(
      readFileSync(join(envPaths.PI_CONFIG_SYNC_BACKUP_DIR, backups[0], backupCmd), "utf8") ===
        "stale command\n",
      "backup command content mismatch",
    );
    await shot(page, "applied");

    const bodyAfterApply = await page.locator("body").innerText();
    assert(bodyAfterApply.includes("已应用"), "apply result missing applied status");
    assert(bodyAfterApply.includes("覆盖项已备份至"), "apply result missing backup path");
    assert(rendererErrors.length === 0, `renderer errors: ${rendererErrors.join(" | ")}`);
    console.log("[e2e] import/preview/apply OK");
    console.log("\nALL PASS");
  } finally {
    await app?.close().catch(() => {});
    stopDevServer();
    if (keep) {
      console.log(`[e2e] kept data dir: ${root}`);
      console.log(`[e2e] screenshots: ${shotsDir}`);
    } else {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error(`\nFAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});

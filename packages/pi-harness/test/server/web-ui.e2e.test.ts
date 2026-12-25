/**
 * 真实浏览器冒烟：--serve 默认（allowlist、无 --allow-admin）托管现有远程网页产物，
 * 打开配对链接 → 点击连接 → 进入应用壳（localStorage 写入 pi.remote）。
 * 没有可用 Chrome 或未构建 renderer-out 时跳过（CI 环境可不依赖浏览器）。
 */
import { afterAll, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const MAIN_ENTRY = join(import.meta.dir, "..", "..", "src", "main.ts");
const WEB_DIR = resolve(import.meta.dir, "../../../../apps/electron/renderer-out");
const CHROME_CANDIDATES = [
  process.env.CHROMIUM_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((p): p is string => Boolean(p));
const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p)) ?? null;
const canRun = Boolean(chromePath && existsSync(join(WEB_DIR, "index.html")));

const CLEARED_ENV = [
  "PI_SESSIONS_DIR",
  "KOVA_SESSIONS_DIR",
  "PI_DB_PATH",
  "PI_TASK_CWD",
  "PI_LIBRARY_ROOT",
  "PI_IDENTITY_DIR",
  "PI_MEMORY_DIR",
  "PI_CHECKPOINT_DIR",
  "PI_TRIGGERS_PATH",
  "PI_MCP_TASKS_PATH",
  "PI_SKILLS_DIR",
  "PI_PLUGINS_DIR",
  "PI_DESIGN_MD_DIR",
  "KOVA_DATA_DIR",
  "KOVA_STANDALONE_DATA_DIR",
  "KOVA_SERVER_TOKEN",
  "KOVA_SERVER_ALLOW_ADMIN",
  "KOVA_SERVE",
  "KOVA_ACP",
  "KOVA_ACP_DATA_DIR",
  "PI_LOCAL_TOOLS",
];

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLEARED_ENV) delete env[key];
  env.HOME = root;
  env.USERPROFILE = root;
  env.KOVA_CREDENTIALS_FILE = join(root, "no-shared-credentials.json");
  env.PI_LOG_LEVEL = "error";
  return env;
}

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

if (!canRun) {
  test.skip("真实浏览器连接 --serve 托管的远程网页（缺 Chrome 或 renderer-out，跳过）", () => {});
} else {
  test(
    "真实浏览器连接 --serve 托管的远程网页（默认 allowlist）",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "kova-web-ui-e2e-"));
      cleanupDirs.push(root);
      const dataDir = join(root, "data");
      const child: ChildProcessWithoutNullStreams = spawn(
        process.execPath,
        [
          MAIN_ENTRY,
          "--serve",
          "--data-dir",
          dataDir,
          "--port",
          "0",
          "--token",
          "web-browser-e2e-token",
          "--web-dir",
          WEB_DIR,
        ],
        { cwd: root, env: isolatedEnv(root), stdio: ["pipe", "pipe", "pipe"] },
      );
      let stderrTail = "";
      let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
      child.on("exit", (code, signal) => {
        exitInfo = { code, signal };
      });
      let ready: {
        event: "listening";
        pairUrl: string;
        httpUrl: string;
        port: number;
        wsUrl: string;
      };
      try {
        ready = await new Promise((resolveReady, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`server not ready\n${stderrTail}`)),
            25_000,
          );
          const rl = createInterface({ input: child.stderr });
          rl.on("line", (line) => {
            stderrTail = (stderrTail + line + "\n").slice(-8000);
            if (!line.startsWith("{")) return;
            try {
              const parsed = JSON.parse(line) as Record<string, unknown>;
              if (parsed.event === "listening") {
                clearTimeout(timer);
                resolveReady(parsed as unknown as typeof ready);
              }
            } catch {
              /* ignore */
            }
          });
          child.once("exit", (code, signal) => {
            clearTimeout(timer);
            reject(new Error(`server exited early (${code}/${signal})\n${stderrTail}`));
          });
        });
        const playwright = (await import("playwright-core")) as {
          chromium: {
            launch: (opts: Record<string, unknown>) => Promise<{
              newPage: () => Promise<any>;
              close: () => Promise<void>;
            }>;
          };
        };
        const browser = await playwright.chromium.launch({
          executablePath: chromePath!,
          headless: true,
          args: ["--no-sandbox"],
        });
        try {
          const page = await browser.newPage();
          const pageErrors: string[] = [];
          page.on("pageerror", (err: Error) => pageErrors.push(err.message));
          await page.goto(ready.pairUrl, { waitUntil: "load", timeout: 30_000 });
          await page.locator('button[type="submit"]').first().waitFor({ timeout: 15_000 });
          await page.locator('button[type="submit"]').first().click();
          await page.waitForFunction(
            () => {
              const raw = window.localStorage.getItem("pi.remote");
              return Boolean(raw && raw.includes('"token"'));
            },
            undefined,
            { timeout: 20_000 },
          );
          const stored = await page.evaluate(() => window.localStorage.getItem("pi.remote"));
          expect(stored).toContain(ready.wsUrl);
          expect(stored).toContain('"token"');
          expect(pageErrors).toEqual([]);
        } finally {
          await browser.close();
        }
      } finally {
        if (!exitInfo) child.kill("SIGTERM");
        await Promise.race([
          new Promise<void>((resolveExit) => {
            if (exitInfo) resolveExit();
            else child.once("exit", () => resolveExit());
          }),
          new Promise<void>((resolveStop) => {
            setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                /* ignore */
              }
              resolveStop();
            }, 5000);
          }),
        ]);
      }
    },
    90_000,
  );
}

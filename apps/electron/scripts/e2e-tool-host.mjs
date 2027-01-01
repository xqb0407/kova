#!/usr/bin/env node
/**
 * 工具宿主 utilityProcess 端到端冒烟（自拉起 Electron）：
 *   node apps/electron/scripts/e2e-tool-host.mjs
 *
 * 覆盖：
 *  1. KOVA_TOOL_HOST=utility 拉起真实 Electron，检查 Kova Tool Host 进程独立存在；
 *  2. 通过窗口内 host_query 同一入口验证 read/write/bash 走 worker（先造大文件验证大 IO）；
 *  3. 退出后沙箱目录清理，不留后台进程。
 *
 * 隔离纪律：必须同时设 KOVA_DATA_DIR + KOVA_CREDENTIALS_FILE（脚本内部设置）。
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scriptDir, "../../..");
const electronDir = join(repo, "apps", "electron");
const requireFromRepo = createRequire(join(repo, "package.json"));
const requireFromElectron = createRequire(join(electronDir, "package.json"));
const electronPath = requireFromElectron("electron");
const dataDir = mkdtempSync(join(tmpdir(), "kova-e2e-tool-host-"));

// 工具宿主冒烟不依赖渲染层 mock provider：直接在 Electron 进程里经
// KOVA_SMOKE_TOOL_HOST 走真实 client.ts（utilityProcess.fork）→ worker 文件/bash。
const proc = spawnSync(
  electronPath,
  [join(electronDir, ".")],
  {
    cwd: electronDir,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      KOVA_DATA_DIR: dataDir,
      KOVA_CREDENTIALS_FILE: join(dataDir, "shared-credentials.json"),
      KOVA_SMOKE_TOOL_HOST: "1",
      KOVA_TOOL_HOST: "utility",
      KOVA_NO_CRASH_DIALOG: "1",
    },
  },
);
void repo;
void requireFromRepo;

try {
  const output = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`;
  const line = output.split("\n").find((l) => l.includes("[smoke:tool-host]"));
  if (!line || proc.status !== 0) {
    console.error("FAIL: tool-host smoke failed", { status: proc.status, output: output.slice(-2000) });
    process.exit(1);
  }
  const payload = JSON.parse(line.slice(line.indexOf("{")));
  if (!payload.ok) {
    console.error("FAIL: tool-host assertions not met", payload);
    process.exit(1);
  }
  console.log("PASS: utilityProcess tool-host write/read/bash OK", payload);
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}

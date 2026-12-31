/**
 * 构建 Kova 无 Electron 宿主后端：
 * 直接以 apps/native-host/src/main-native.ts 为入口，经 esbuild 打包：
 *   alias "electron"          → apps/native-host/src/electron-shim.ts
 *   alias "electron-updater"  → apps/native-host/src/updater-shim.ts
 *
 * 关键点：external 里 **不能** 放 "electron"，否则 shim 不会生效！
 * 同时 external 排除 ws / node-pty / sherpa-onnx-node / better-sqlite3（原生或可选运行时依赖）。
 */
import esbuild from "esbuild";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureNodePtyExecutable } from "./ensure-native-deps.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const distDir = join(pkgRoot, "dist");

ensureNodePtyExecutable();

rmSync(distDir, { recursive: true, force: true });

const watch = process.argv.includes("--watch");

const options = {
  entryPoints: [join(pkgRoot, "src/main-native.ts")],
  outfile: join(distDir, "main-native.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  sourcemap: true,
  // 把 __dirname 保持为运行期 bundle 所在目录（Node CJS 原生 __dirname 即是如此）
  alias: {
    electron: join(pkgRoot, "src/electron-shim.ts"),
    "electron-updater": join(pkgRoot, "src/updater-shim.ts"),
    // native-host 包自身没有 pi-protocol 的 node_modules 链接（apps/electron 才有）
    "pi-protocol/credential-file": join(pkgRoot, "../../packages/pi-protocol/src/credential-file.ts"),
  },
  external: ["ws", "node-pty", "sherpa-onnx-node", "better-sqlite3", "bufferutil", "utf-8-validate"],
  logLevel: "info",
};

/** 把 kova-worker / kova-automation 链接到 dist/binaries/（pi-agent.ts / automation-service.ts 默认查找路径） */
function linkSidecarBinaries() {
  const binDir = join(distDir, "binaries");
  mkdirSync(binDir, { recursive: true });
  // 主仓根（worktree 场景通过 git-common-dir 定位主 checkout，也能拿到主仓已编译的 binaries）
  let primaryRoot = "";
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: pkgRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    primaryRoot = dirname(commonDir);
  } catch {
    /* ignore */
  }
  for (const name of ["kova-worker", "kova-automation"]) {
    if (existsSync(join(binDir, name))) continue;
    const candidates = [
      join(dirname(pkgRoot), "electron", "binaries", name),
      ...(primaryRoot ? [join(primaryRoot, "apps", "electron", "binaries", name)] : []),
    ];
    const found = candidates.find((p) => existsSync(p));
    if (found) {
      try {
        symlinkSync(found, join(binDir, name));
      } catch {
        /* ignore */
      }
    }
  }
}

if (watch) {
  const ctx = await esbuild.context(options);
  linkSidecarBinaries();
  await ctx.watch();
} else {
  await esbuild.build(options);
  linkSidecarBinaries();
  console.log("[build] native-host → apps/native-host/dist/main-native.cjs");
}

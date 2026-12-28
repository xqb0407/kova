/**
 * 构建 sidecar 单文件二进制到 Electron 壳的产物目录：
 *   apps/electron/binaries/<os>-<arch>/{kova-worker,kova-automation,kova}（Windows 上自动追加 .exe）
 *   原生构建同时维护 apps/electron/binaries/<name> 根别名供 dev 使用。
 *
 * 用法：bun run scripts/build-sidecar.ts [--arch arm64|x64]
 *   默认宿主架构；--arch 用于同一平台内交叉编译（CI 在 arm64 mac 上补 x64）。
 *
 * 一并构建 kova-automation（独立调度进程）与 kova（统一 CLI 入口，需与
 * kova-worker 同目录以解析运行时）。三者共用同一套：
 * bun --compile → 稳定别名 → macOS ad-hoc 签名 → 冒烟。
 *
 * 优先用 rustc 的 host 三元组；没装 rustc 的开发机回退到 platform/arch 映射表，
 * 保证本地与 CI 矩阵（macos-latest / windows-latest）各自原生构建时产物路径正确。
 *
 * compile 后**冒烟验产物**：拉起刚编出来的二进制，走一次 ping/pong。dev 模式下
 * sidecar 只在 electron dev 启动那刻编一次，之后改 TS 源码不会自动生效——真正
 * 咬人的场景是「产物压根没跑起来」：三元组写错落到了别的路径、上一台机器的
 * 旧二进制被照单全收、编出来启动即崩。没有这一步，这些都要等到用户发出第一
 * 条消息才以"助手没反应"的形式暴露出来，而那时人已经在查模型/网络了。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";

/** platform/arch → rustc 三元组（产物命名；交叉编译时也用它选目标） */
const TRIPLE_BY_PLATFORM_ARCH: Record<string, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
};

/** platform/arch → bun --compile 的 target 名（支持同平台交叉编译） */
const BUN_TARGET_BY_PLATFORM_ARCH: Record<string, string> = {
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-x64": "bun-darwin-x64",
  "win32-x64": "bun-windows-x64",
  "linux-x64": "bun-linux-x64",
  "linux-arm64": "bun-linux-arm64",
};

type TargetArch = "arm64" | "x64";

const hostArch: TargetArch = process.arch === "arm64" ? "arm64" : "x64";
/** 与 electron-builder 的 ${os} 宏一致：mac / win / linux */
const osKey =
  process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux";

/** 需要构建的二进制；顺序即构建/冒烟顺序。
 *  extraEntries 是 `--compile` 的附加入口：被 Bun 嵌进二进制，运行时按
 *  相对源码路径解析（PTC 的 QuickJS worker 用，见 tools/codemode-runtime.ts）。 */
const BINARIES = [
  {
    name: "kova-worker",
    entry: "src/index.ts",
    label: "sidecar",
    extraEntries: ["src/tools/codemode-worker.ts"],
  },
  { name: "kova-automation", entry: "src/automation/entry.ts", label: "automation", extraEntries: [] },
  {
    name: "kova",
    entry: "../../../packages/kova-cli/src/index.ts",
    label: "cli",
    extraEntries: [],
  },
] as const;

// 包根目录（scripts/ 的上一级），bun build 与 outfile 的相对路径都以它为基准。
// 必须用 import.meta.dir：new URL("..", import.meta.url).pathname 在 Windows 上
// 会返回 "/D:/Users/..." 这种带前导斜杠的非法路径，当 cwd 用会让 bun build
// 找不到入口文件。口径与同目录另两个脚本一致。
const pkgRoot = resolve(import.meta.dir, "..");

// Electron 壳：产物进 apps/electron/binaries/（宿主按稳定别名拉起）
const outfileDir = resolve(pkgRoot, "../../electron/binaries");
const aliasExt = process.platform === "win32" ? ".exe" : "";

// ACP initialize 的 agentInfo.version 权威源：apps/electron/package.json。
// sidecar 是独立编译产物，运行时拿不到宿主 package.json，所以构建时注入常量；
// KOVA_VERSION（桌面壳拉起时传入）仍优先，见 acp/config.ts。
const appVersion = (() => {
  const pkgPath = resolve(pkgRoot, "../../../apps/electron/package.json");
  const doc = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
  if (typeof doc.version !== "string" || !doc.version.trim()) {
    throw new Error(`无法从 ${pkgPath} 读取 version`);
  }
  return doc.version.trim();
})();

interface BuiltBinary {
  name: string;
  label: string;
  compiledPath: string;
}

/** --arch 指定目标架构；默认宿主架构。只支持同平台交叉（mac arm64 ↔ x64）。 */
function parseTargetArch(): TargetArch {
  const eqArg = process.argv.find((arg) => arg.startsWith("--arch="));
  let raw: string | undefined;
  if (eqArg) {
    raw = eqArg.slice("--arch=".length);
  } else {
    const index = process.argv.indexOf("--arch");
    raw = index >= 0 ? process.argv[index + 1] : undefined;
  }
  if (raw == null) return hostArch;
  if (raw !== "arm64" && raw !== "x64") {
    throw new Error(`--arch 只支持 arm64 / x64，收到：${raw}`);
  }
  return raw;
}

/** Bun.spawnSync 对 ENOENT 是**抛异常**而不是返回非零：rustc 缺席必须捕获，
 *  走 platform/arch 回退映射（否则没装 rustc 的开发机连第一行都过不去）。 */
function resolveTriple(targetArch: TargetArch): string {
  // 原生构建优先信任 rustc 的 host；交叉编译用映射表
  if (targetArch === hostArch) {
    let host: string | undefined;
    try {
      const rustc = Bun.spawnSync(["rustc", "-vV"]);
      host = /^host:\s*(.+)$/m.exec(rustc.stdout.toString())?.[1];
    } catch {
      /* rustc 不在 PATH：走 platform/arch 回退 */
    }
    if (host) return host;
  }
  const triple = TRIPLE_BY_PLATFORM_ARCH[`${process.platform}-${targetArch}`];
  if (!triple) {
    throw new Error(
      "无法解析目标三元组：rustc 不在 PATH 中，且平台映射表里没有 " +
        `${process.platform}-${targetArch}`,
    );
  }
  return triple;
}

/** 改名卫生：清掉旧名（pi-agent*）产物与本地模式运行残留，免得打包目录里
 *  新旧两套并存、任务管理器里也看不出到底在跑哪个。 */
function cleanupLegacyArtifacts(): void {
  mkdirSync(outfileDir, { recursive: true });
  for (const stale of readdirSync(outfileDir)) {
    const isOldName = stale.startsWith("pi-agent");
    const isRunDroppings =
      stale.endsWith(".db") || stale.includes(".db-") || stale === "sessions";
    if (isOldName || isRunDroppings) {
      rmSync(join(outfileDir, stale), { recursive: true, force: true });
      console.log(`[build] 清理 ${isOldName ? "旧名产物" : "运行残留"}：${stale}`);
    }
  }
}

function adhocSignDarwin(targets: string[]): void {
  if (process.platform !== "darwin") return;

  // macOS：必须重新 ad-hoc 签名，不能留 bun 的 linker-signed 状态。
  // 实测（Apple Silicon，macOS 24.6）：bun --compile 产物带 flags=adhoc,linker-signed
  // 且 `codesign --verify` 报 "code or signature have been modified"；该状态的二进制
  // 被 cp 成别名后，内核 exec 会既不运行也不报错地**卡死**——进程停在 UE 状态、
  // 零输出、kill -9 无效。`codesign --force --sign -` 后 verify 通过、启动稳定。
  for (const target of targets) {
    const sign = Bun.spawnSync(["codesign", "--force", "--sign", "-", target], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (sign.exitCode !== 0) {
      console.error(`✗ ad-hoc 签名失败：${target}\n${sign.stderr.toString()}`);
      process.exit(sign.exitCode ?? 1);
    }
  }
}

/** 编译一个二进制并生成稳定别名；macOS 上补 ad-hoc 签名。 */
function buildBinary(
  targetArch: TargetArch,
  triple: string,
  targetDir: string,
  name: string,
  entry: string,
  label: string,
  extraEntries: readonly string[] = [],
): BuiltBinary {
  const outfile = `../../electron/binaries/${name}-${triple}`;
  // 清掉上一次编译的两种命名，避免 Bun 是否补 .exe 的差异留下陈旧产物
  rmSync(resolve(pkgRoot, outfile), { force: true });
  rmSync(resolve(pkgRoot, `${outfile}.exe`), { force: true });
  const bunTarget = BUN_TARGET_BY_PLATFORM_ARCH[`${process.platform}-${targetArch}`];
  if (!bunTarget) {
    throw new Error(`没有 ${process.platform}-${targetArch} 的 bun compile target`);
  }
  // --root 必须显式钉在包根：附加入口在编译产物里的 key 是「相对构建 root」的路径，
  // 而 root 默认取所有入口的共同祖先目录。入口是 src/index.ts + src/tools/... 时
  // 共同祖先是 src/，key 会变成 "./tools/codemode-worker.ts"，运行时按源码路径
  // "./src/tools/codemode-worker.ts" 就取不到，报 ModuleNotFound（Windows 实测）。
  // --target 让 arm64 主机也能产出 x64 单文件（Bun 会取目标平台的运行时）。
  const build = Bun.spawnSync(
    [
      "bun",
      "build",
      entry,
      ...extraEntries,
      "--compile",
      `--target=${bunTarget}`,
      "--root",
      pkgRoot,
      "--outfile",
      outfile,
      "--define",
      `KOVA_APP_VERSION=${JSON.stringify(appVersion)}`,
    ],
    {
      cwd: pkgRoot,
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

  // Bun 在 Windows 上可能自动补 .exe；两种都探一下，后面复制/冒烟用同一路径
  const compiledPath = [
    resolve(pkgRoot, outfile),
    resolve(pkgRoot, `${outfile}.exe`),
  ].find((p) => existsSync(p));
  if (!compiledPath) {
    console.error(`✗ 找不到编译产物：${resolve(pkgRoot, outfile)}(.exe)`);
    process.exit(1);
  }

  // 打包用稳定别名：electron-builder 的 extraResources 从 binaries/<os>-<arch>/ 取
  mkdirSync(targetDir, { recursive: true });
  const aliasPath = join(targetDir, `${name}${aliasExt}`);
  try {
    copyFileSync(compiledPath, aliasPath);
  } catch (err) {
    console.error(`✗ 复制稳定别名失败：${aliasPath}`);
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const signed = [resolve(pkgRoot, outfile), aliasPath];
  // 原生构建同时维护根别名（scripts/dev.mjs 的 KOVA_DEV_BINARY 用）；交叉产物不覆盖它
  if (targetArch === hostArch) {
    const devAliasPath = join(outfileDir, `${name}${aliasExt}`);
    try {
      copyFileSync(compiledPath, devAliasPath);
    } catch (err) {
      console.error(`✗ 复制 dev 稳定别名失败：${devAliasPath}`);
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    signed.push(devAliasPath);
  }

  adhocSignDarwin(signed);
  return { name, label, compiledPath };
}

/** 交叉产物能不能在当前主机跑：mac arm64 上装 Rosetta 后可跑 x64。 */
function crossRunner(targetArch: TargetArch): string[] | null {
  if (targetArch === hostArch) return [];
  if (process.platform === "darwin" && hostArch === "arm64" && targetArch === "x64") {
    const probe = Bun.spawnSync(["/usr/bin/arch", "-x86_64", "/usr/bin/true"]);
    if (probe.exitCode === 0) return ["/usr/bin/arch", "-x86_64"];
  }
  return null;
}

/**
 * 冒烟：起进程 → 写一行 ping → 等 pong。任一环不成立即构建失败（带 stderr）。
 *
 * standalone=true 时验的是 --standalone 形态：数据目录由 --data-dir 推导，
 * 没有 PI_SESSIONS_DIR / 本地库路径等任何逐项变量，pong 之后还要确认
 * state.db 真的落在了数据目录里。
 */
async function smokeCheck(
  host: string,
  binary: string,
  label: string,
  runner: string[] = [],
  options: { standalone?: boolean } = {},
): Promise<void> {
  const standalone = options.standalone === true;
  // 必须跑**无宿主模式**（不注入 PI_SESSIONS_DIR）：宿主模式下 sidecar 启动即向
  // 宿主发 host_query（加载自定义提供商），没有宿主应答就永远卡在初始化闸门，
  // 我们的 ping 排在闸门后面，永远等不到 pong。本地模式用进程内 SQLite，
  // 不碰开发机真实数据，答得也快。
  const sandbox = resolve(pkgRoot, standalone ? ".build-smoke-standalone" : ".build-smoke");
  rmSync(sandbox, { recursive: true, force: true });
  mkdirSync(sandbox, { recursive: true });
  const proc = Bun.spawn(
    [...runner, binary, ...(standalone ? ["--standalone", "--data-dir", sandbox] : [])],
    {
      cwd: sandbox,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        // 两个变量都要显式清空：automation entry 优先读 KOVA_SESSIONS_DIR，
        // 不能让开发机 shell 里偶发的值把冒烟写进真实 sessions 目录。
        PI_SESSIONS_DIR: undefined,
        KOVA_SESSIONS_DIR: undefined,
        // standalone 的库/任务工作区等全部由 --data-dir 推导：逐项覆盖变量也
        // 显式清空，否则开发机 shell 里偶发的 PI_DB_PATH 会让下面的落盘检查失真
        ...(standalone
          ? {
              PI_DB_PATH: undefined,
              PI_TASK_CWD: undefined,
              PI_LIBRARY_ROOT: undefined,
              PI_IDENTITY_DIR: undefined,
              PI_MEMORY_DIR: undefined,
              PI_CHECKPOINT_DIR: undefined,
              PI_TRIGGERS_PATH: undefined,
              PI_MCP_TASKS_PATH: undefined,
              PI_SKILLS_DIR: undefined,
              PI_PLUGINS_DIR: undefined,
              PI_DESIGN_MD_DIR: undefined,
            }
          : {
              PI_DB_PATH: resolve(sandbox, "smoke.db"),
              PI_TASK_CWD: resolve(sandbox, "task-workspace"),
            }),
        // 编译产物必须真的能加载 shell 解析器的 WASM；失败则启动期直接崩，
        // 让 build smoke 拦住，而不是等线上第一条命令才降级。
        PI_SHELL_POLICY_SELFTEST: "1",
      },
    },
  );
  let stderr = "";
  void new Response(proc.stderr).text().then((t) => (stderr = t));
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const timer = setTimeout(() => void proc.kill(), 30_000);
  // stderr 在 finally 之后才可能读全（进程刚退），所以把失败连同它一起抛出
  const fail = (msg: string): never => {
    const e = new Error(`[${label}] ${msg}`) as Error & { stderr?: string };
    e.stderr = stderr;
    throw e;
  };
  try {
    proc.stdin.write(JSON.stringify({ type: "ping", id: "buildcheck" }) + "\n");
    proc.stdin.flush();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (const line of buf.split("\n")) {
        if (!line.includes("buildcheck")) continue;
        try {
          const frame = JSON.parse(line) as { id?: string; type?: string };
          if (frame.id === "buildcheck" && frame.type === "pong") {
            if (standalone && !existsSync(resolve(sandbox, "state.db"))) {
              fail("--standalone 起来了，但 state.db 没落在 --data-dir 下");
            }
            console.log(`${label} ${standalone ? "standalone " : ""}smoke check ok (${host})`);
            return;
          }
        } catch {
          /* 半行/非 JSON 噪声：继续读到 pong 为止 */
        }
      }
    }
    fail("产物启动后没有回应 ping（进程先退了？）");
  } finally {
    clearTimeout(timer);
    proc.kill();
    await proc.exited;
    rmSync(sandbox, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const targetArch = parseTargetArch();
  const triple = resolveTriple(targetArch);
  const targetDir = join(outfileDir, `${osKey}-${targetArch}`);
  const cross = targetArch !== hostArch;
  console.log(
    `[build] target ${osKey}-${targetArch} (${triple})` +
      (cross ? `，host=${hostArch}，交叉编译` : ""),
  );
  cleanupLegacyArtifacts();
  mkdirSync(targetDir, { recursive: true });

  const built = BINARIES.map(({ name, entry, label, extraEntries }) =>
    buildBinary(targetArch, triple, targetDir, name, entry, label, extraEntries),
  );
  const runner = crossRunner(targetArch);
  if (runner == null) {
    console.log("[build] 当前主机无法执行目标架构，跳过运行时冒烟（包内架构由 afterPack 校验）");
    return;
  }
  for (const binary of built) {
    if (binary.name === "kova") {
      await kovaSmokeCheck(triple, binary.compiledPath, runner);
      continue;
    }
    await smokeCheck(triple, binary.compiledPath, binary.label, runner);
    // ACP / standalone 冒烟只挂 sidecar（kova-worker）；automation 调度进程
    // 没有 ACP 形态，也不单独跑 agent
    if (binary.name === "kova-worker") {
      await acpSmokeCheck(triple, binary.compiledPath, runner);
      await smokeCheck(triple, binary.compiledPath, binary.label, runner, {
        standalone: true,
      });
    }
  }
}

/**
 * kova CLI 冒烟：验证版本注入/帮助输出；若同目录已有 kova-worker（宿主架构
 * 构建会先产出根别名），再走一次 app-server --stdio 的 ping/pong，确认编译后
 * 的 resolveWorkerCommand 同目录解析与 ndjson 转发都成立。
 */
async function kovaSmokeCheck(
  host: string,
  binary: string,
  runner: string[] = [],
): Promise<void> {
  const baseEnv = {
    ...process.env,
    KOVA_VERSION: undefined,
    PI_SESSIONS_DIR: undefined,
    KOVA_SESSIONS_DIR: undefined,
  };
  const versionRun = Bun.spawnSync([...runner, binary, "--version"], {
    env: baseEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const version = versionRun.stdout.toString().trim();
  if (versionRun.exitCode !== 0 || version !== appVersion) {
    throw new Error(
      `kova CLI --version 失败：exit=${versionRun.exitCode} stdout=${JSON.stringify(version)} ` +
        `期望 ${JSON.stringify(appVersion)} stderr=${versionRun.stderr.toString().slice(0, 500)}`,
    );
  }
  const helpRun = Bun.spawnSync([...runner, binary, "--help"], {
    env: baseEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (helpRun.exitCode !== 0 || !helpRun.stdout.toString().includes("app-server")) {
    throw new Error(`kova CLI --help 失败：exit=${helpRun.exitCode}`);
  }
  const sibling = join(
    resolve(binary, ".."),
    process.platform === "win32" ? "kova-worker.exe" : "kova-worker",
  );
  if (!existsSync(sibling)) {
    console.log(`kova cli smoke check ok (${host}, version=${version}; 无同目录 kova-worker，跳过 app-server 冒烟)`);
    return;
  }
  const sandbox = resolve(pkgRoot, ".build-smoke-kova");
  rmSync(sandbox, { recursive: true, force: true });
  mkdirSync(sandbox, { recursive: true });
  const proc = Bun.spawn([...runner, binary, "app-server", "--stdio", "--data-dir", sandbox], {
    cwd: sandbox,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...baseEnv,
      PI_DB_PATH: undefined,
      PI_TASK_CWD: undefined,
      PI_LIBRARY_ROOT: undefined,
      PI_IDENTITY_DIR: undefined,
      PI_MEMORY_DIR: undefined,
      PI_CHECKPOINT_DIR: undefined,
      PI_TRIGGERS_PATH: undefined,
      PI_MCP_TASKS_PATH: undefined,
      PI_SKILLS_DIR: undefined,
      PI_PLUGINS_DIR: undefined,
      PI_DESIGN_MD_DIR: undefined,
    },
  });
  let stderr = "";
  void new Response(proc.stderr).text().then((t) => (stderr = t));
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const timer = setTimeout(() => void proc.kill(), 30_000);
  try {
    proc.stdin.write(JSON.stringify({ type: "ping", id: "clicheck" }) + "\n");
    proc.stdin.flush();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (const line of buf.split("\n")) {
        if (!line.includes("clicheck")) continue;
        try {
          const frame = JSON.parse(line) as { id?: string; type?: string };
          if (frame.id === "clicheck" && frame.type === "pong") {
            console.log(`kova cli smoke check ok (${host}, version=${version}, app-server ping/pong)`);
            return;
          }
        } catch {
          /* 半行噪声 */
        }
      }
    }
    throw new Error(`kova app-server --stdio 没有回应 ping；stderr=${stderr.slice(0, 1000)}`);
  } finally {
    clearTimeout(timer);
    proc.kill();
    await proc.exited;
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/**
 * ACP 冒烟：--acp 启动后 stdout 必须是 JSON-RPC 2.0，initialize 必须回 result。
 * 这一步专门拦「SDK/zod 没打进单文件产物」「frame sink 没装、内部 NDJSON 泄漏」
 * 这类只在编译产物上出现的问题。
 */
async function acpSmokeCheck(
  host: string,
  binary: string,
  runner: string[] = [],
): Promise<void> {
  const sandbox = resolve(pkgRoot, ".build-smoke-acp");
  rmSync(sandbox, { recursive: true, force: true });
  mkdirSync(sandbox, { recursive: true });
  const proc = Bun.spawn([...runner, binary, "--acp"], {
    cwd: sandbox,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PI_SESSIONS_DIR: undefined,
      KOVA_ACP_DATA_DIR: sandbox,
      // 清掉外部 KOVA_VERSION，确保冒烟验证的是编译期 --define 注入的版本，
      // 而不是恰好从构建 shell 继承来的同名环境变量。
      KOVA_VERSION: undefined,
    },
  });
  let stderr = "";
  void new Response(proc.stderr).text().then((t) => (stderr = t));
  const fail = (msg: string): never => {
    const e = new Error(msg) as Error & { stderr?: string };
    e.stderr = stderr;
    throw e;
  };
  const timer = setTimeout(() => void proc.kill(), 30_000);
  try {
    proc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {} },
      }) + "\n",
    );
    proc.stdin.flush();
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (const line of buf.split("\n")) {
        if (!line.trim() || !line.includes('"id":1')) continue;
        let parsed: {
          jsonrpc?: string;
          id?: number;
          result?: {
            protocolVersion?: number;
            agentInfo?: { version?: string };
          };
        } | null = null;
        try {
          parsed = JSON.parse(line);
        } catch {
          fail(`ACP stdout 不是合法 JSON-RPC：${line.slice(0, 200)}`);
        }
        if (!parsed) continue;
        if (parsed.jsonrpc !== "2.0") {
          fail(`ACP stdout 出现非 JSON-RPC 行：${line.slice(0, 200)}`);
        }
        if (parsed.id === 1 && parsed.result?.protocolVersion === 1) {
          const version = parsed.result.agentInfo?.version;
          if (version !== appVersion) {
            fail(
              `ACP initialize agentInfo.version=${JSON.stringify(version)}，` +
                `期望 ${JSON.stringify(appVersion)}（--define 版本注入失效？）`,
            );
          }
          console.log(`sidecar ACP smoke check ok (${host}, version=${appVersion})`);
          return;
        }
      }
    }
    fail("ACP 产物启动后没有回应 initialize（进程先退了？）");
  } finally {
    clearTimeout(timer);
    proc.kill();
    await proc.exited;
    rmSync(sandbox, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (err) {
  const stderr = (err as { stderr?: string }).stderr ?? "";
  console.error(
    `\nsidecar 构建/冒烟失败：${err instanceof Error ? err.message : String(err)}\n` +
      (stderr ? `产物 stderr：\n${stderr.slice(0, 2000)}\n` : "") +
      `若产物根本不在该路径，先删掉 apps/electron/binaries/ 下别的三元组产物再重编。`,
  );
  process.exit(1);
}

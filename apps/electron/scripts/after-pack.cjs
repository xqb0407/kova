/**
 * electron-builder afterPack 钩子，两件事：
 *
 * 1.（全平台）sidecar / CLI 二进制打包断言。宿主只按稳定别名拉起 sidecar
 *    （kova-worker / kova-automation，见 main/pi-agent.ts 与
 *    main/automation-service.ts 的 candidates；另有随包分发的 CLI 别名 kova）；
 *    带 host 三元组的那份是构建/
 *    冒烟中间产物，extraResources 的 !kova-*-filter 负责把它挡在包外——
 *    否则一份 ~90-100MB 的二进制背两遍，压缩后每个仍多 ~40MB（mac dmg
 *    实测 +87MB）。这里兜底防回归：三元组副本再次出现、别名没进包、或
 *    sidecar 架构与目标包不一致（Intel 包混进 arm64 侧车），直接 fail 打包，
 *    而不是默默背着一堆死重量或发一个跑不起来的包。
 * 2.（仅 macOS）签名兜底。正常发版由 electron-builder 用 CSC_LINK /
 *    CSC_NAME 指定的固定证书签名（Apple Development 或自签名均可）：
 *    应用内更新（Squirrel.Mac）会把更新包的 designated requirement 与当前
 *    运行的应用比对，ad-hoc 的 requirement 是 cdhash、每次构建都会变，所以
 *    必须让签名身份跨版本稳定。TCC（屏幕录制/麦克风/自动化等）授权也按这个
 *    身份记，换身份等于换应用。
 *    没配签名身份时（本地开发构建）才在这里做 ad-hoc 深签，保证 ARM 机器能跑。
 *    此时不要开 hardened runtime：ad-hoc 没有 Team ID，Electron 加载
 *    Electron Framework 时 library validation 会让 dyld 直接拒载（实测报
 *    "different Team IDs"）。封印自洽（codesign --verify --deep --strict
 *    通过），未公证的首次打开仍需一次 GUI 引导。
 */
const { execFileSync } = require("node:child_process");
const { chmodSync, cpSync, existsSync, readdirSync } = require("node:fs");
const path = require("node:path");

/** 宿主实际拉起的 sidecar / CLI 稳定别名；新增别名时同步维护这份清单 */
const SIDECAR_ALIASES = ["kova-worker", "kova-automation", "kova"];

/**
 * node-pty 的 spawn-helper 经 asar 解包后丢失可执行位——上游 npm 包里
 * prebuilds 目录下的 spawn-helper 就是 644，而 macOS 的 PTY 派生要 exec
 * 这个 helper：没有 x 位，终端面板直接报 posix_spawnp failed。解包后统一
 * 补执行权限（仅 darwin 的 prebuilds 里有这个文件）。
 */
function fixSpawnHelperPerms(context) {
  const resources =
    context.electronPlatformName === "darwin"
      ? path.join(
          context.appOutDir,
          context.packager.appInfo.productFilename + ".app",
          "Contents",
          "Resources",
        )
      : path.join(context.appOutDir, "resources");
  const nodePtyDir = path.join(
    resources,
    "app.asar.unpacked",
    "node_modules",
    "node-pty",
  );
  if (!existsSync(nodePtyDir)) return;
  let fixed = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name === "spawn-helper") {
        chmodSync(p, 0o755);
        fixed += 1;
      }
    }
  };
  walk(nodePtyDir);
  if (fixed > 0) console.log(`[after-pack] spawn-helper 执行权限已补: ${fixed} 处`);
}

function checkPackagedBinaries(context) {
  const binariesDir = path.join(
    context.packager.getResourcesDir(context.appOutDir),
    "binaries",
  );
  let entries;
  try {
    entries = readdirSync(binariesDir).filter((name) => !name.startsWith("."));
  } catch {
    throw new Error(
      `[after-pack] binaries 目录没进包：${binariesDir}。` +
        `检查 electron-builder extraResources 的 binaries 配置`,
    );
  }
  // 别名带 .exe 仅在 Windows 目标上（与 build-sidecar 的 aliasExt 同口径）
  const exeSuffix = context.electronPlatformName === "win32" ? ".exe" : "";
  const missing = SIDECAR_ALIASES.filter(
    (alias) => !entries.includes(alias + exeSuffix),
  );
  if (missing.length > 0) {
    throw new Error(
      `[after-pack] 宿主要拉起的 sidecar 别名没进包：${missing.join("、")}` +
        `（找的是 ${binariesDir}）。检查 electron-builder extraResources 的 binaries 配置`,
    );
  }
  const aliasSet = new Set(SIDECAR_ALIASES);
  const duplicates = entries.filter((name) => {
    const base = name.replace(/\.exe$/i, "");
    if (aliasSet.has(base)) return false;
    return SIDECAR_ALIASES.some((alias) => base.startsWith(`${alias}-`));
  });
  if (duplicates.length > 0) {
    throw new Error(
      `[after-pack] sidecar CLI 的三元组副本周进了包（同一份二进制背两遍，安装包体积翻倍）：` +
        `${duplicates.join("、")}。检查 electron-builder extraResources 的 !kova-*-* filter`,
    );
  }
  // 双架构包必须各装各的 sidecar：Intel 包里混进 arm64 侧车会在 spawn 时报
  // "Bad CPU type in executable"。extraResources 按 binaries/<os>-<arch> 取，
  // 这里兜底断言，配置写错直接 fail，不发坏包。
  if (context.electronPlatformName === "darwin") {
    const expected = context.arch === 1 ? "x86_64" : context.arch === 3 ? "arm64" : null;
    if (expected) {
      for (const alias of SIDECAR_ALIASES) {
        const binPath = path.join(binariesDir, alias);
        const arches = execFileSync("lipo", ["-archs", binPath], { encoding: "utf8" })
          .trim()
          .split(/\s+/);
        if (!arches.includes(expected)) {
          throw new Error(
            `[after-pack] sidecar 架构不匹配：${alias} 是 ${arches.join("/")}，目标 ${expected}。` +
              `检查 extraResources 是否按 binaries/<os>-<arch> 取目录`,
          );
        }
      }
    }
  }
  console.log(`[after-pack] binaries 校验通过（仅稳定别名、架构匹配）：${entries.join("、")}`);
}

/**
 * 本地语音依赖：beforePack 收集到 native/，这里在签名前实拷到 Resources/native。
 *
 * 为什么不用 extraResources：bun workspace 下该目录在 beforePack 才生成，
 * electron-builder 对 extraResources 的源路径在配置阶段就解析，目录里含
 * node_modules 时实测拷不进去（构建日志只打 "copying" 但包内为空）。
 * 放在 afterPack 里同步拷贝，既绕开这个时序问题，也保证随后的 ad-hoc/正式
 * 签名把 .node 与 dylib 一起封进 bundle。
 */
function ensureVoiceNative(context) {
  const resourcesDir = context.packager.getResourcesDir(context.appOutDir);
  const dest = path.join(resourcesDir, "native");
  const src = path.join(__dirname, "..", "native");
  if (!existsSync(dest) && existsSync(src)) {
    cpSync(src, dest, { recursive: true, dereference: true });
    console.log("[after-pack] 本地语音原生依赖已拷入 Resources/native");
  }
}

/**
 * 校验本地语音依赖落位：主进程从 Resources/native/node_modules 加载 N-API
 * 模块。缺了不影响启动，但语音输入一切换到本地模型就报错——这里前置拦下。
 */
function checkVoiceNative(context) {
  const resourcesDir = context.packager.getResourcesDir(context.appOutDir);
  const nativeModules = path.join(resourcesDir, "native", "node_modules");
  const osName = context.electronPlatformName === "win32" ? "win" : context.electronPlatformName;
  const archName = context.arch === 1 ? "x64" : context.arch === 3 ? "arm64" : null;
  const platformDir = archName
    ? path.join(nativeModules, `sherpa-onnx-${osName}-${archName}`)
    : null;
  const missing = [];
  // 主包是 JS 包装（.node 在平台包里），这里只校验入口与平台二进制
  if (!existsSync(path.join(nativeModules, "sherpa-onnx-node", "addon.js"))) {
    missing.push("native/node_modules/sherpa-onnx-node/addon.js");
  }
  if (platformDir && !existsSync(path.join(platformDir, "sherpa-onnx.node"))) {
    missing.push(`native/node_modules/sherpa-onnx-${osName}-${archName}/sherpa-onnx.node`);
  }
  if (missing.length > 0) {
    throw new Error(
      `[after-pack] 本地语音原生依赖没进包：${missing.join("、")}。` +
        `检查 electron-builder extraResources 的 native 规则与 beforePack 收集结果`,
    );
  }
  console.log("[after-pack] 本地语音原生依赖校验通过");
}

/** 是否配置了正式签名身份：有的话交给 electron-builder 在 afterPack 之后签 */
function hasSigningIdentity(context) {
  if (process.env.CSC_LINK?.trim() || process.env.CSC_NAME?.trim()) return true;
  return Boolean(context.packager?.platformSpecificBuildOptions?.identity);
}

exports.default = async function afterPack(context) {
  checkPackagedBinaries(context);
  ensureVoiceNative(context);
  checkVoiceNative(context);
  fixSpawnHelperPerms(context);
  if (context.electronPlatformName !== "darwin") return;
  if (hasSigningIdentity(context)) {
    console.log("[after-pack] 已配置签名身份，跳过 ad-hoc 兜底（交给 electron-builder 签名）");
    return;
  }
  const appName = context.packager.appInfo.productFilename + ".app";
  const appPath = path.join(context.appOutDir, appName);
  execFileSync("codesign", ["--force", "--deep", "-s", "-", appPath], { stdio: "inherit" });
  execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "inherit" });
  console.log(`[after-pack] ad-hoc signed + verified: ${appPath}`);
};

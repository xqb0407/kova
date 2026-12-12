/**
 * 打包前收集本地语音原生依赖：bun workspace 把 sherpa-onnx-node 做成指向
 * .bun store 的符号链接，electron-builder 的依赖遍历不会跟随它进包。
 *
 * 这里把「主包 + 当前目标平台的预编译包」实拷到 apps/electron/native/，
 * 由 extraResources 放到 Resources/native。运行时主进程从
 * resources/native/node_modules/sherpa-onnx-node 加载；两个包同放一个
 * node_modules 下，addon.js 的 `../sherpa-onnx-<os>-<arch>` 相对查找即可命中。
 */
const { cpSync, existsSync, mkdirSync, rmSync } = require("fs");
const path = require("path");
const { createRequire } = require("module");

const electronDir = path.join(__dirname, "..");
const nativeRoot = path.join(electronDir, "native");

function archName(arch) {
  // electron-builder Arch enum: 0=ia32, 1=x64, 3=arm64（与 after-pack 同口径）
  if (arch === 1) return "x64";
  if (arch === 3) return "arm64";
  if (arch === 0) return "ia32";
  return null;
}

exports.default = async function beforePack(context) {
  const os = context.electronPlatformName === "win32" ? "win" : context.electronPlatformName;
  const arch = archName(context.arch);
  if (!arch) throw new Error(`[before-pack] unsupported arch: ${context.arch}`);

  const req = createRequire(path.join(electronDir, "package.json"));
  const sherpaPkg = req.resolve("sherpa-onnx-node/package.json");
  const sherpaDir = path.dirname(sherpaPkg);
  const platformName = `sherpa-onnx-${os}-${arch}`;

  let platformPkg = null;
  try {
    platformPkg = req.resolve(`${platformName}/package.json`);
  } catch {
    // bun 把平台可选依赖嵌在 sherpa 包自己的 node_modules 里：从那里再解析
    try {
      platformPkg = createRequire(path.join(sherpaDir, "package.json")).resolve(
        `${platformName}/package.json`,
      );
    } catch {
      platformPkg = null;
    }
  }
  if (!platformPkg || !existsSync(platformPkg)) {
    throw new Error(
      `[before-pack] 缺少 ${platformName}：请在当前架构（${os}-${arch}）上跑 bun install，` +
        `双架构发布用对应 arch 的 CI 构建`,
    );
  }

  rmSync(nativeRoot, { recursive: true, force: true });
  const outDir = path.join(nativeRoot, "node_modules");
  mkdirSync(outDir, { recursive: true });
  cpSync(sherpaDir, path.join(outDir, "sherpa-onnx-node"), {
    recursive: true,
    dereference: true,
  });
  cpSync(path.dirname(platformPkg), path.join(outDir, platformName), {
    recursive: true,
    dereference: true,
  });
  console.log(
    `[before-pack] 本地语音原生依赖已收集：${path.relative(electronDir, outDir)}（${platformName}）`,
  );
};

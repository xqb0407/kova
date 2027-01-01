// Electron 主进程与 preload 打包：TS 源 → dist/*.cjs（CJS 单文件最稳：
// 共享单例如 ipc 的 commands Map、store 的 db 连接必须同模块实例，不能拆包）。
//
// tool-host.cjs 是独立进程（utilityProcess.fork），它的内存单例与 main 隔离是
// 天然正确的，单独打成独立 CJS 入口。
//
// --watch：常驻增量重建（scripts/dev.mjs 用），保留 sourcemap 不压缩。
import esbuild from "esbuild";
import { rmSync } from "node:fs";

const watch = process.argv.includes("--watch");
const distDir = new URL("../dist", import.meta.url).pathname;

const common = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  // 生产也生成 sourcemap（electron-builder.yml 已排除 *.map 不进包），
  // 便于用生产报错栈定位压缩后位置；包内不含源码。
  sourcemap: true,
  minifyWhitespace: !watch,
  minifySyntax: !watch,
  legalComments: "none",
  external: ["electron", "node-pty", "ws", "better-sqlite3", "electron-updater", "sherpa-onnx-node"],
};

const entries = [
  ["main/index.ts", "dist/main.cjs"],
  ["preload/index.ts", "dist/preload.cjs"],
  ["preload/browser-guest.ts", "dist/browser-guest.cjs"],
  ["main/tool-host/entry.ts", "dist/tool-host.cjs"],
];

let completedBuilds = 0;
let readyAnnounced = false;
const announce = {
  name: "announce",
  setup(build) {
    build.onEnd((result) => {
      completedBuilds += 1;
      console.log(result.errors.length ? "[build] rebuilt (有错误)" : "[build] rebuilt");
      if (watch && !readyAnnounced && completedBuilds >= entries.length) {
        readyAnnounced = true;
        console.log("[build] watch ready");
      }
    });
  },
};

rmSync(distDir, { recursive: true, force: true });

if (watch) {
  for (const [entry, outfile] of entries) {
    const ctx = await esbuild.context({ ...common, entryPoints: [entry], outfile, plugins: [announce] });
    await ctx.watch();
  }
} else {
  for (const [entry, outfile] of entries) {
    await esbuild.build({ ...common, entryPoints: [entry], outfile });
  }
  console.log("[build] electron main+preload+tool-host → dist/");
}
